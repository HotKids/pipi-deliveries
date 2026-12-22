package me.pipi.deliveries.data;

import android.content.ContentValues;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import java.util.ArrayList;
import java.util.Map;
import me.pipi.deliveries.data.ExpressRepository.AutomaticOwnershipState;
import me.pipi.deliveries.data.ExpressRepository.ManualQueryWrite;
import me.pipi.deliveries.data.ExpressRepository.OwnerAttribution;
import me.pipi.deliveries.model.CainiaoRoute;
import me.pipi.deliveries.model.CarrierNormalization;
import me.pipi.deliveries.model.ExpressItem;
import me.pipi.deliveries.model.ExpressQueryResult;
import me.pipi.deliveries.model.ExpressStatusNormalizer;
import me.pipi.deliveries.model.ExpressTimeline;
import me.pipi.deliveries.model.StatusSemantic;
import me.pipi.deliveries.model.WorkerStatusProjection;
import me.pipi.deliveries.network.ExpressLog;
import static me.pipi.deliveries.data.ExpressRepository.LEDGER_FEED_STATUS_STRUCTURED;

final class ExpressRepositoryMerge {
    private final ExpressRepository repo;

    ExpressRepositoryMerge(ExpressRepository repo) {
        this.repo = repo;
    }

    /** Commits a successful foreground/manual result through the existing owner source. */
    void saveManualQueryResult(
            ExpressQueryResult result, String phone, String bindingSource) {
        saveManualQueryResult(
                result, phone, bindingSource, System.currentTimeMillis());
    }

    void saveManualQueryResult(
            ExpressQueryResult result, String phone, String bindingSource,
            long successfulAt) {
        saveManualQueryResult(
                result, phone, bindingSource, successfulAt,
                result != null && ManualTimelineAuthorityPolicy.completeByContract(
                        result.timelineProvider));
    }

    void saveManualQueryResult(
            ExpressQueryResult result, String phone, String bindingSource,
            long successfulAt, boolean complete) {
        if (result == null) return;
        String provider = TimelineSlot.normalize(result.timelineProvider);
        String source = ExpressRepositoryDetailStore.manualOwnerSource(provider, bindingSource);
        ExpressItem owner = saveManualOwnerResult(
                result, phone, source, bindingSource, successfulAt, complete);
        if (owner == null) return;
        if (!owner.manuallyAdded && owner.usesSourceManualTakeover()) return;
        if (TimelineSlot.isAccount(provider)) {
            repo.saveAccountTimeline(result, TimelineSlot.bindingSourceOf(provider));
        } else if (TimelineSlot.V4_QUERY.equals(provider)) {
            repo.saveV4Timeline(result);
        } else if (TimelineSlot.V6_QUERY.equals(provider)) {
            // Meizu query history stays in its owner-scoped sidecar, outside shared caches.
        } else {
            repo.saveKuaidi100Timeline(result);
        }
    }

    private ExpressItem saveManualOwnerResult(
            ExpressQueryResult result, String phone, String source, String bindingSource,
            long successfulAt) {
        return saveManualOwnerResult(
                result, phone, source, bindingSource, successfulAt,
                result != null && ManualTimelineAuthorityPolicy.completeByContract(
                        result.timelineProvider));
    }

    private ExpressItem saveManualOwnerResult(
            ExpressQueryResult result, String phone, String source, String bindingSource,
            long successfulAt, boolean complete) {
        if (!Kuaidi100TimelinePolicy.hasTimedTracking(result)) return null;
        ExpressItem owner;
        synchronized (repo) {
            owner = repo.findRawByWaybill(result.waybill, bindingSource);
        }
        // R-29 (AGENTS §9, 2026-09-03): for an account-projected waybill a provider package
        // older than the order's own first feed node minus a day is another parcel's history.
        if (ExpressRepositoryDetails.droppedAsForeign(owner, result)) return owner;
        if (owner == null || manualResultMarksOwnerManual(owner)) {
            if (owner == null || !owner.manuallyAdded) {
                return saveNewManualOwnerTimeline(
                        owner, result, phone, source, bindingSource, successfulAt, complete);
            }
            return repo.saveOwnerManualTimeline(
                    owner, result, phone, bindingSource, successfulAt, complete);
        }
        if (!manualResultWritesOwnerRow(owner)) {
            return repo.saveOwnerManualTimeline(
                    owner, result, phone, bindingSource, successfulAt, complete);
        }
        repo.saveQuery(result, phone, source, false, false, false);
        synchronized (repo) {
            owner = repo.findRawByWaybill(result.waybill, bindingSource);
        }
        return owner;
    }

    /** Creates or promotes a manual owner and its first visible provider package atomically. */
    private ExpressItem saveNewManualOwnerTimeline(
            ExpressItem expectedOwner, ExpressQueryResult result,
            String phone, String source, String bindingSource, long successfulAt,
            boolean complete) {
        String normalized = ExpressSourcePolicy.normalizeWaybill(result.waybill);
        String provider = TimelineSlot.normalize(result.timelineProvider);
        String selectedBindingSource = ExpressRepository.normalizeBindingSource(bindingSource);
        String incomingOwner = ExpressSourcePolicy.source(source);
        if (normalized.isEmpty() || provider.isEmpty()
                || selectedBindingSource.isEmpty()
                || !selectedBindingSource.equals(
                ExpressSourcePolicy.bindingSourceForOwner(incomingOwner))) return expectedOwner;

        ExpressItem previous;
        ExpressItem current;
        synchronized (repo) {
            SQLiteDatabase db = repo.database();
            db.beginTransaction();
            try {
                ExpressItem raw = repo.findRawByWaybill(result.waybill, selectedBindingSource);
                if (expectedOwner != null && !ExpressRepository.sameOwnerIdentity(raw, expectedOwner)) {
                    return expectedOwner;
                }
                if (raw != null && !raw.manuallyAdded
                        && !manualResultMarksOwnerManual(raw)) return raw;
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
                    long rowId = db.insertOrThrow(
                            ExpressDatabase.EXPRESS_TABLE, null,
                            newManualOwnerValues(
                                    result, phone, normalized, incomingOwner));
                    raw = repo.findRaw(rowId);
                } else if (!raw.manuallyAdded) {
                    ContentValues promotion = new ContentValues();
                    promotion.put("data3", "manual");
                    if (raw.phone.isEmpty() && !ExpressRepository.clean(phone).isEmpty()) {
                        promotion.put("subPhone", ExpressRepository.clean(phone));
                    }
                    db.update(ExpressDatabase.EXPRESS_TABLE, promotion, "_id=?",
                            new String[]{Long.toString(raw.rowId)});
                    raw = repo.findRaw(raw.rowId);
                }
                if (raw == null || !raw.manuallyAdded) {
                    throw new IllegalStateException("Manual owner persistence failed");
                }
                String ownerBindingSource = ExpressSourcePolicy.bindingSourceForOwner(
                        raw.stateOwner.isEmpty() ? raw.source : raw.stateOwner);
                if (!selectedBindingSource.equals(ownerBindingSource)) {
                    throw new IllegalStateException("Manual owner source changed");
                }
                String routeUrl = ManualRoutePolicy.meizuKuaidi100Url(provider, result);
                OwnerAttribution routeAttribution = ExpressRepositoryOwnership.currentOwnerAttribution(db, raw);
                if (!routeUrl.isEmpty() && routeAttribution != null) {
                    ExpressRepositoryRoutes.saveManualRoute(db, routeAttribution, new ManualQueryWrite(
                            provider, result, ExpressRepository.preferNonEmpty(phone, raw.phone),
                            Math.max(1L, successfulAt), complete, true, routeUrl));
                }
                ManualTimelineAuthorityPolicy.Candidate cached = repo.manualTimelineCandidate(
                        db, raw, provider);
                ManualTimelineAuthorityPolicy.Candidate refreshed =
                        new ManualTimelineAuthorityPolicy.Candidate(
                                provider, result, Math.max(1L, successfulAt), complete);
                ManualTimelineAuthorityPolicy.Candidate merged =
                        ManualTimelineAuthorityPolicy.mergeSameProvider(cached, refreshed, previous);
                if (merged == null) {
                    throw new IllegalStateException("Manual timeline is not authoritative");
                }
                long inserted = db.insertWithOnConflict(
                        ExpressDatabase.OWNER_MANUAL_TIMELINE_TABLE, null,
                        ExpressRepositoryTimeline.manualTimelineValues(
                                raw, merged, ExpressRepository.preferNonEmpty(phone, raw.phone),
                                ownerBindingSource),
                        SQLiteDatabase.CONFLICT_REPLACE);
                if (inserted < 0L) {
                    throw new IllegalStateException("Manual timeline persistence failed");
                }
                db.delete(ExpressDatabase.KUAIDI100_PENDING_TABLE,
                        "normalized_waybill=?", new String[]{normalized});
                current = repo.findByWaybill(result.waybill, selectedBindingSource);
                current = repo.stageNotification(db, previous, current, null, storedBefore, persistedBefore);
                db.setTransactionSuccessful();
            } finally {
                db.endTransaction();
            }
        }
        repo.publishChange();
        return current;
    }

    ContentValues newManualOwnerValues(
            ExpressQueryResult result, String phone,
            String normalized, String incomingOwner) {
        // Meizu's K100 URL is presentation-only manual sidecar state. It must not become the
        // shipment owner's source route when Meizu happens to create the first manual package.
        boolean meizuManualPackage = TimelineSlot.V6_QUERY.equals(
                TimelineSlot.normalize(result.timelineProvider));
        String selectedRoute = meizuManualPackage ? ""
                : ExpressSourcePolicy.selectDetailUrl("", result.detailUrl);
        String routeInterface = ExpressRepository.clean(result.routeInterface);
        if (routeInterface.isEmpty()) {
            routeInterface = CainiaoRoute.interfaceFromToken(selectedRoute);
        }
        if (routeInterface.isEmpty()) {
            routeInterface = CainiaoRoute.interfaceFromLegacyUrl(selectedRoute);
        }
        if (CainiaoRoute.isLegacyCredentialedUrl(selectedRoute)) {
            selectedRoute = CainiaoRoute.token(routeInterface);
        }
        String routeCredential = ExpressRepository.preferNonEmpty(
                result.routeCredential,
                CainiaoRoute.isLegacyCredentialedUrl(selectedRoute) ? selectedRoute : "");
        EncryptedExpressFields.Result encryptedRoute =
                EncryptedExpressFields.tryEncode(routeCredential);
        if (!routeCredential.isEmpty() && !encryptedRoute.available) {
            selectedRoute = "";
            routeInterface = "";
        } else if (CainiaoRoute.isLegacyCredentialedUrl(selectedRoute)) {
            selectedRoute = CainiaoRoute.token(routeInterface);
        }

        ContentValues values = new ContentValues();
        values.put("subPhone", ExpressRepository.clean(phone));
        values.put("mailNo", ExpressRepository.clean(result.waybill));
        values.put("normalizedMailNo", normalized);
        values.put("cpCode", ExpressRepository.clean(result.courierCode));
        values.put("cpName", CarrierRegistry.companyName(
                result.courierCode, result.companyName));
        putCarrierNormalization(values, result.carrierNormalization);
        values.put("data2", CarrierRegistry.localIconUri(
                repo.context, result.courierCode, result.companyName));
        values.put("data3", "manual");
        values.put("logsiticsStatus", StatusSemantic.UNKNOWN.storageCode);
        values.put("logisticsStatusDesc", StatusSemantic.UNKNOWN.label);
        values.put("lastLogisticDetail", "");
        values.put("logisticsGmtModified", "");
        values.put("packageDyn", "[]");
        values.put("statusEventTime", 0L);
        values.put("stateOwner", incomingOwner);
        values.put("fromCp", incomingOwner);
        values.put("moreInfoUrl", selectedRoute);
        values.put("routeOwner", selectedRoute.isEmpty() ? "" : incomingOwner);
        values.put("routeInterface", routeInterface);
        if (encryptedRoute.available) {
            values.put("routeCredential", encryptedRoute.value);
        }
        values.put("canShow", 1);
        values.put("isDeleted", 0);
        values.put("updatedAt", System.currentTimeMillis());
        return values;
    }

    static void putCarrierNormalization(
            ContentValues values, CarrierNormalization normalization) {
        if (values == null || normalization == null || !normalization.present()) return;
        values.put("carrierStandardCode", normalization.standardCode);
        values.put("carrierDisplayName", normalization.displayName);
        values.put("carrierKuaidi100Code", normalization.kuaidi100Code);
        values.put("carrierIsBuiltIn", normalization.builtIn == null
                ? -1 : normalization.builtIn ? 1 : 0);
        values.put("carrierTableVersion", normalization.tableVersion);
    }

    static boolean manualResultWritesOwnerRow(ExpressItem owner) {
        if (owner == null) return true;
        String currentOwner = owner.stateOwner.isEmpty() ? owner.source : owner.stateOwner;
        return !ExpressRepository.isAutomaticAccountOwner(currentOwner);
    }

    static boolean manualResultMarksOwnerManual(ExpressItem owner) {
        if (owner == null || owner.manuallyAdded) return true;
        String currentOwner = owner.stateOwner.isEmpty() ? owner.source : owner.stateOwner;
        return !ExpressRepository.isAutomaticAccountOwner(currentOwner);
    }

    /** Persists one complete automatic observation and applies only the frozen global owner. */
    void saveAutomaticObservation(
            ExpressQueryResult result, String phone, String packageOwner,
            String bindingGeneration, long observedAt) {
        if (result == null
                || ExpressStatusNormalizer.isProviderErrorDetail(result.latestDetail)) return;
        String provider = AutomaticOwnershipPolicy.providerForPackageOwner(packageOwner);
        if (provider.isEmpty()) return;
        ExpressItem previousPresented = null;
        // R1 and the baselines read the row as persisted before this write (4039 review (2026-12-08), round 3, iOS
        // review A).
        ExpressItem persistedBefore = null;
        ExpressItem currentPresented = null;
        // Only the round in which a projected order lands on an existing waybill row sets it.
        ExpressItem mergedPresented = null;
        boolean changed = false;
        // A reused waybill number (user 2026-10-02): the old record's rows this round removed, and its number.
        ArrayList<Long> reusedRows = null;
        String reusedWaybill = "";
        String reusedFrom = "";
        String reusedTo = "";
        synchronized (repo) {
            SQLiteDatabase db = repo.database();
            db.beginTransaction();
            try {
                String normalized = ExpressRepositoryOwnership.automaticIdentity(db, result.waybill, packageOwner);
                if (normalized.isEmpty()) return;
                String bindingSource = ExpressSourcePolicy.bindingSourceForOwner(provider);
                String effectivePhone = ExpressRepository.preferNonEmpty(result.phone, phone);
                if (!ExpressRepository.isCurrentBindingGeneration(
                        db, effectivePhone, bindingSource, bindingGeneration)) return;
                if (ExpressRepository.rejectsUnboundAutomaticWrite(
                        db, normalized, bindingSource, effectivePhone)) return;
                // A projected order can supply the first structured completion for its parcel.
                if (ExpressSourcePolicy.SOURCE_INTERFACE5_JD.equals(
                        ExpressSourcePolicy.source(packageOwner))
                        && result.semantic == StatusSemantic.COMPLETED
                        && !repo.orderProjection(result.waybill, bindingSource).waybill.isEmpty()
                        && (!result.structuredStatusEvidence
                        || JingDongOrderCompletionPolicy.clean(result, result.waybill).semantic
                                != StatusSemantic.COMPLETED)) {
                    return;
                }
                ExpressQueryResult cleaned = repo.cleanJdAutomaticPacket(result, packageOwner,
                        repo.observationRow(db, result, packageOwner));
                if (cleaned != result && !Kuaidi100TimelinePolicy.hasTimedTracking(cleaned)
                        && !ManualTimelineAuthorityPolicy.hasStructuredStatus(cleaned)) return;
                result = cleaned;
                String deletionKey = ExpressRepositoryRetention.automaticDeletionKey(result.waybill, packageOwner);
                if (ExpressAutomaticDeletionFence.blocks(db, deletionKey, result,
                        AutomaticOwnershipPolicy.isQualified(packageOwner, result), System.currentTimeMillis())) return;
                // 承运商复用旧运单号（用户 2026-10-01/02「C 新件优先（含 A）」「至少晚 24 小时」「当新件初次出现，不通知」，
                // 四端）：新件把这一行拿走——旧记录按一次留存删除处理，新件随后照首次出现入库、不通知；已被新件拿走的
                // 号码上再来的旧记录不再写入。
                int reuse = repo.waybillReuse(db, normalized, result, packageOwner, Math.max(1L, observedAt));
                if (reuse < 0) return;
                if (reuse > 0) {
                    reusedFrom = ExpressRepositoryOwnership.reuseLogProvider(repo.findAnyRawByIdentity(db, normalized));
                    reusedTo = "interface6".equals(bindingSource) ? "v6" : "v5";
                    reusedRows = ExpressRepositoryOwnership.retireReusedWaybill(db, normalized);
                    reusedWaybill = normalized;
                }
                // 留存窗口外的件不首次入库（Pipi 的 expiredRejected 同口径）：上游列表还会
                // 列出 8 月底签收的订单，每小时清理后再导入就会「已下单 → 已签收」重新通知。
                if (repo.findAnyRawByIdentity(db, normalized) == null
                        && ExpressVisibilityPolicy.isExpiredResult(
                        result, Math.max(1L, observedAt))) {
                    ExpressLog.retentionRejected(result, "expired");
                    return;
                }
                boolean qualified = AutomaticOwnershipPolicy.isQualified(packageOwner, result);
                // 这一轮真正并进行里的那一行（acceptedBefore 是它写入前的样子，新建时为 null）；只有它的新节点
                // 才去扩展同运单的 v5_query。
                long acceptedRowId = 0L;
                ExpressItem acceptedBefore = null;
                // Decision A: when this carrier record is attached to a projected order holding the
                // waybill, that visible order row lists its status; read the row before the slot moves.
                ExpressItem lenderOwnerBefore = qualified
                        ? repo.lendingOrderRow(db, normalized, packageOwner, result.waybill) : null;
                // 4039 review (2026-12-08), BASE: the order row's stored timelines before its carrier record moves.
                Map<String, ExpressQueryResult> lenderStoredBefore = lenderOwnerBefore == null ? null
                        : repo.storedTimelinesBefore(db, repo.findManualOwner(db, lenderOwnerBefore.rowId), false);
                if (qualified) {
                    upsertAutomaticObservation(
                            db, normalized, provider, packageOwner,
                            result, effectivePhone, bindingGeneration,
                            Math.max(1L, observedAt));
                }
                AutomaticOwnershipState ownership = ExpressRepositoryOwnership.automaticOwnershipState(db, normalized);
                // Ownership plan T1/T2 (user decision 2026-09-25): a record writes only its own row;
                // an order keeps its order number as its record after it is projected onto a waybill.
                String recordKey = ExpressSourcePolicy.normalizeWaybill(result.waybill);
                String owningRecord = ExpressRepositoryOwnership.ownerRecordKey(db, ownership);
                boolean ownRecord = owningRecord.isEmpty() || owningRecord.equals(recordKey);
                boolean sameOwner = ownership != null && ownRecord
                        && provider.equals(ownership.ownerProvider)
                        && ExpressRepository.clean(bindingGeneration).equals(
                        ownership.ownerBindingGeneration);
                if (ownership != null && !ownRecord) {
                    // Another record holds this waybill: the waybill row an order was projected onto,
                    // the first of two orders, or an order holding it before its waybill record came.
                    ExpressItem ownerRow = ownership.ownerRowId > 0L
                            ? repo.findRaw(db, ownership.ownerRowId) : null;
                    ExpressItem own = repo.findRecordRow(db, recordKey, packageOwner);
                    boolean vacant = ownership.ownerProvider.isEmpty() || ownerRow == null;
                    boolean misfire = !vacant && ownership.missCount > 0
                            && observedAt >= ownership.cooldownUntil;
                    if (qualified && (vacant || misfire)) {
                        // §5.3/§5.4 handoff, or an owner row that is gone: ownership moves to this
                        // record's own row (§5.5 whole package); the previous owner row is not written.
                        previousPresented = repo.previousAutomaticPresentation(
                                db, ownerRow != null ? ownerRow : own);
                        persistedBefore = repo.persistedBeforeHold(db, ownerRow != null ? ownerRow : own);
                        long rowId = materializeAutomaticPackage(
                                db, own, result, phone, packageOwner,
                                Math.max(1L, observedAt), false);
                        acceptedRowId = rowId;
                        acceptedBefore = own;
                        ExpressRepositoryOwnership.putAutomaticOwnership(
                                db, normalized, provider, effectivePhone,
                                bindingGeneration, rowId,
                                Math.max(1L, observedAt), Math.max(1L, observedAt),
                                0, "", misfire ? Math.max(1L, observedAt)
                                        + AutomaticOwnershipPolicy.TAKEOVER_COOLDOWN_MS
                                        : ownership.cooldownUntil,
                                AutomaticOwnershipPolicy.isJingDongSource(result.sourceProvider)
                                        && result.semantic == StatusSemantic.COMPLETED,
                                recordKey);
                        // 4039 review (2026-12-08), identity change: the previous owner row, if it is still there.
                        repo.releaseSigningHoldOnIdentityChange(db, ownerRow, rowId);
                        currentPresented = repo.currentAutomaticPresentation(db, repo.findRaw(db, rowId));
                        changed = true;
                    } else if (own != null && own.rowId != ownership.ownerRowId) {
                        // T3: the attached record keeps writing its own row (retention, detail page);
                        // the row stays hidden from the list, widgets and notifications.
                        previousPresented = repo.previousAutomaticPresentation(db, own);
                        persistedBefore = repo.persistedBeforeHold(db, own);
                        boolean frozen = AutomaticOwnershipPolicy.isJingDongSource(
                                own.sourceProvider)
                                && own.sourceSemantic == StatusSemantic.COMPLETED;
                        if (!frozen) {
                            materializeAutomaticPackage(
                                    db, own, result, phone, packageOwner,
                                    Math.max(1L, observedAt), true);
                        } else if (result.carrierNormalization.present()) {
                            ContentValues normalization = new ContentValues();
                            putCarrierNormalization(
                                    normalization, result.carrierNormalization);
                            db.update(ExpressDatabase.EXPRESS_TABLE, normalization, "_id=?",
                                    new String[]{Long.toString(own.rowId)});
                        }
                        currentPresented = repo.currentAutomaticPresentation(db, repo.findRaw(db, own.rowId));
                        changed = !frozen || result.carrierNormalization.present();
                    }
                } else if (ownership == null && !qualified) {
                    if (ExpressSourcePolicy.isAccountOrderOwner(packageOwner)) {
                        // T1: the order's own row, never a same-number waybill or manual row.
                        ExpressItem provisional = repo.findRecordRow(db, recordKey, packageOwner);
                        previousPresented = repo.previousAutomaticPresentation(db, provisional);
                        persistedBefore = repo.persistedBeforeHold(db, provisional);
                        long rowId = materializeAutomaticPackage(
                                db, provisional, result, phone, packageOwner,
                                Math.max(1L, observedAt), provisional != null);
                        acceptedRowId = rowId;
                        acceptedBefore = provisional;
                        currentPresented = repo.currentAutomaticPresentation(db, repo.findRaw(db, rowId));
                        changed = true;
                    }
                } else if (qualified || sameOwner) {
                    ExpressItem target = ownership == null
                            ? repo.findRecordRow(db, recordKey, packageOwner)
                            : repo.findRaw(db, ownership.ownerRowId);
                    // A provisional order may already have a signed, owner-attributed query.
                    previousPresented = target == null ? null
                            : repo.projectTimelineAuthorities(repo.findManualOwner(db, target.rowId));
                    OwnerAttribution targetAttribution = ExpressRepositoryOwnership.currentOwnerAttribution(db, previousPresented);
                    if (targetAttribution != null && bindingSource.equals(targetAttribution.bindingSource)
                            && ExpressRepository.clean(bindingGeneration).equals(targetAttribution.bindingGeneration)
                            && previousPresented != null && previousPresented.isJingDongSource()
                            && previousPresented.semantic == StatusSemantic.COMPLETED
                            && ExpressLifecycleTimes.signedEvidenceAt(previousPresented, null,
                                    System.currentTimeMillis()) > 0L
                            && result.semantic == StatusSemantic.COMPLETED
                            && (ExpressSourcePolicy.isAccountOrderOwner(packageOwner)
                            || result.workerStatus != null && "ORDER".equals(result.workerStatus.scope))) return;
                    if (ownership == null || ownership.ownerProvider.isEmpty()) {
                        previousPresented = repo.previousAutomaticPresentation(db, target);
                        persistedBefore = repo.persistedBeforeHold(db, target);
                        // 4039 review (2026-12-08), identity change: the record takes a same-number manual row (§5.2),
                        // rebinds a row whose binding was invalidated, or takes a row another phone wrote.
                        boolean identityChange = target != null && (target.manuallyAdded || ownership != null
                                || !ExpressRepository.normalizePhoneDigits(target.phone).equals(ExpressRepository.normalizePhoneDigits(effectivePhone)));
                        long rowId = materializeAutomaticPackage(
                                db, target, result, phone, packageOwner,
                                Math.max(1L, observedAt), false);
                        acceptedRowId = rowId;
                        acceptedBefore = target;
                        ExpressRepositoryOwnership.putAutomaticOwnership(
                                db, normalized, provider, effectivePhone,
                                bindingGeneration, rowId,
                                Math.max(1L, observedAt), Math.max(1L, observedAt),
                                0, "", ownership == null ? 0L : ownership.cooldownUntil,
                                AutomaticOwnershipPolicy.isJingDongSource(result.sourceProvider)
                                        && result.semantic == StatusSemantic.COMPLETED,
                                recordKey);
                        if (identityChange) repo.releaseSigningHoldOnIdentityChange(db, target, rowId);
                        // 4039 review (2026-12-08), identity change: the other rows listed under the number (a manual
                        // row the order's projection already lists) are attached to this row from now on.
                        repo.releaseListedSigningHolds(db, normalized, rowId);
                        currentPresented = repo.currentAutomaticPresentation(db, repo.findRaw(db, rowId));
                        changed = true;
                    } else if (sameOwner) {
                        long rowId = target == null
                                ? materializeAutomaticPackage(
                                db, null, result, phone, packageOwner,
                                Math.max(1L, observedAt), false)
                                : target.rowId;
                        if (target == null) acceptedRowId = rowId;
                        previousPresented = repo.previousAutomaticPresentation(db, target);
                        persistedBefore = repo.persistedBeforeHold(db, target);
                        boolean frozen = ownership.displayFrozen
                                || target != null
                                && AutomaticOwnershipPolicy.isJingDongSource(
                                target.sourceProvider)
                                && target.sourceSemantic == StatusSemantic.COMPLETED;
                        boolean mergeRound = !frozen && ExpressRepositoryOwnership.orderLandsOnWaybillRow(
                                packageOwner, result, normalized, target);
                        if (!frozen && target != null) {
                            // The T1 guard may give the record its own row instead of this one.
                            rowId = materializeAutomaticPackage(
                                    db, target, result, phone, packageOwner,
                                    Math.max(1L, observedAt), true);
                            acceptedRowId = rowId;
                            acceptedBefore = target;
                        } else if (frozen && target != null
                                && result.carrierNormalization.present()) {
                            ContentValues normalization = new ContentValues();
                            putCarrierNormalization(
                                    normalization, result.carrierNormalization);
                            db.update(ExpressDatabase.EXPRESS_TABLE, normalization, "_id=?",
                                    new String[]{Long.toString(target.rowId)});
                        }
                        boolean nowFrozen = frozen
                                || AutomaticOwnershipPolicy.isJingDongSource(
                                result.sourceProvider)
                                && result.semantic == StatusSemantic.COMPLETED;
                        ExpressRepositoryOwnership.putAutomaticOwnership(
                                db, normalized, provider, effectivePhone,
                                bindingGeneration, rowId,
                                ownership.claimedAt,
                                Math.max(ownership.lastObservedAt, observedAt),
                                0, "", ownership.cooldownUntil, nowFrozen, recordKey);
                        currentPresented = repo.currentAutomaticPresentation(db, repo.findRaw(db, rowId));
                        // The raw read shows no order projection; the merge round compares what is shown.
                        if (mergeRound) {
                            mergedPresented = repo.projectTimelineAuthorities(repo.findManualOwner(db, rowId));
                        }
                        changed = !frozen || result.carrierNormalization.present();
                    } else if (ownership.missCount > 0
                            && observedAt >= ownership.cooldownUntil) {
                        previousPresented = repo.previousAutomaticPresentation(db, target);
                        persistedBefore = repo.persistedBeforeHold(db, target);
                        long rowId = materializeAutomaticPackage(
                                db, target, result, phone, packageOwner,
                                Math.max(1L, observedAt), false);
                        acceptedRowId = rowId;
                        acceptedBefore = target;
                        ExpressRepositoryOwnership.putAutomaticOwnership(
                                db, normalized, provider, effectivePhone,
                                bindingGeneration, rowId,
                                Math.max(1L, observedAt), Math.max(1L, observedAt),
                                0, "", Math.max(1L, observedAt)
                                        + AutomaticOwnershipPolicy.TAKEOVER_COOLDOWN_MS,
                                AutomaticOwnershipPolicy.isJingDongSource(result.sourceProvider)
                                        && result.semantic == StatusSemantic.COMPLETED,
                                recordKey);
                        // 4039 review (2026-12-08), identity change: the misfired owner row passes to this binding.
                        repo.releaseSigningHoldOnIdentityChange(db, target, rowId);
                        currentPresented = repo.currentAutomaticPresentation(db, repo.findRaw(db, rowId));
                        changed = true;
                    }
                }
                Map<String, ExpressQueryResult> storedBefore = null;
                if (acceptedRowId > 0L) {
                    // 4039 review (2026-12-08), BASE: a JD row's v5 detail takes the list increment below; the baseline
                    // reads it as it was (the row itself is already written, so its feed is left out).
                    ExpressItem accepted = repo.findManualOwner(db, acceptedRowId);
                    if (accepted != null && accepted.isJingDongSource()) {
                        storedBefore = repo.storedTimelinesBefore(db, accepted, true);
                    }
                    extendJingDongQueryWithListIncrement(db, acceptedRowId,
                            acceptedBefore == null ? result.waybill : acceptedBefore.waybill, result.waybill);
                    if (qualified) ExpressAutomaticDeletionFence.release(db, deletionKey);
                }
                if (changed) currentPresented = repo.stageNotification(
                        db, previousPresented, currentPresented, mergedPresented, storedBefore, persistedBefore);
                if (lenderOwnerBefore != null) {
                    // The visible order row notifies under the existing rules when what it lists
                    // changed; an unchanged adoption on a later round stages nothing.
                    ExpressItem lenderOwnerAfter = repo.projectTimelineAuthorities(
                            repo.findManualOwner(db, lenderOwnerBefore.rowId));
                    if (lenderOwnerAfter != null
                            && !ExpressRepositoryAttribution.samePresentation(lenderOwnerBefore, lenderOwnerAfter)) {
                        repo.stageNotification(db, lenderOwnerBefore, lenderOwnerAfter, null, lenderStoredBefore);
                        changed = true;
                    }
                }
                db.setTransactionSuccessful();
            } finally {
                db.endTransaction();
            }
        }
        // Reached only after the commit (every early return above rolls the transaction back).
        if (reusedRows != null) {
            // Pipi 同一事件（account.owner.superseded）：不带运单号、行号或手机号。
            ExpressLog.write("account.owner.superseded", "takeoverReason", "waybill_reuse",
                    "fromProvider", reusedFrom, "toProvider", reusedTo);
            repo.forgetReusedWaybill(reusedWaybill, reusedRows);
            changed = true;
        }
        if (changed) repo.publishChange();
    }

    /**
     * 用户定 2026-09-13（iOS mergeAccountShipmentPackage 早已实现；Lite 漏了，2026-09-24 补齐）：京东列表被接受的
     * 更新节点，增量扩展同运单的已有 v5_query，走同一个账号历史合并；列表快照本身照旧独立，重复的增量幂等。
     * 不发请求，没有 query 就不新建；菜鸟、京粉页和手动包不参与。「同运单」指这一行当前的号（投影后是承运商运单号），
     * 所以投影前按订单号查的旧包投影后不再对得上，不去碰它；只接同一账号归属的包。
     *
     * <p>{@code rowWaybill} 是这一行写入这条观测之前的号，{@code observedWaybill} 是观测自己的号（订单就是订单号），
     * 两个不一样就不扩展：两个订单投影到同一个承运商运单号时（已有的合并），B 的列表更新会写进 A 那一行、写完这一行
     * 的号就成了 B，再按这一行去扩展就把 B 的节点并进了 A 查回来的 query（2026-09-24）。</p>
     */
    private void extendJingDongQueryWithListIncrement(
            SQLiteDatabase db, long rowId, String rowWaybill, String observedWaybill) {
        if (!ExpressSourcePolicy.normalizeWaybill(rowWaybill).equals(
                ExpressSourcePolicy.normalizeWaybill(observedWaybill))) return;
        // 原始行不带订单投影，displayWaybill() 会退回订单号；这里要的是列表当前的号。
        ExpressItem row = repo.findManualOwner(db, rowId);
        if (row == null || !row.isJingDongSource() || !ExpressRepositoryDetailRefresh.isInterface5Automatic(row)) return;
        String key = ExpressSourcePolicy.normalizeWaybill(row.displayWaybill());
        if (key.isEmpty()) return;
        ExpressQueryResult query = ExpressRepository.timeline(
                db, ExpressDatabase.ACCOUNT_V5_TIMELINE_TABLE, key, TimelineSlot.V5_QUERY);
        if (!Kuaidi100TimelinePolicy.hasTimedTracking(query)) return;
        OwnerAttribution stored = ExpressRepositoryAttribution.accountQueryOwner(db, key);
        if (stored == null || !stored.equals(ExpressRepositoryOwnership.currentOwnerAttribution(db, row))) return;
        WorkerStatusProjection status = WorkerStatusProjection.cached(row.tracksJson);
        boolean structured = status != null && status.structured
                && status.matches(row.sourceSemantic, row.statusEventTime);
        ExpressQueryResult feed = sourcePackage(row).withWaybill(query.waybill);
        if (structured) feed = feed.withWorkerStatus(status);
        feed = feed.withManualStatusEvidence(row.statusDescription, structured);
        if (Kuaidi100TimelinePolicy.latestTimedEventMillis(feed)
                <= Kuaidi100TimelinePolicy.latestTimedEventMillis(query)) return;
        repo.saveTimeline(ExpressDatabase.ACCOUNT_V5_TIMELINE_TABLE, feed, stored);
    }

    void upsertAutomaticObservation(
            SQLiteDatabase db, String normalized, String provider, String packageOwner,
            ExpressQueryResult result, String phone, String bindingGeneration,
            long observedAt) {
        result = repo.cleanJdAutomaticPacket(result, packageOwner, repo.observationRow(db, result, packageOwner));
        // T1: each upstream record keeps its own slot, so an order projected onto a waybill no
        // longer replaces the waybill record's observation (or another order's).
        String recordKey = ExpressSourcePolicy.normalizeWaybill(result.waybill);
        ContentValues values = new ContentValues();
        values.put("normalized_waybill", normalized);
        values.put("owner_provider", provider);
        values.put("binding_generation", ExpressRepository.clean(bindingGeneration));
        values.put("record_key", recordKey);
        values.put("package_owner", ExpressSourcePolicy.source(packageOwner));
        values.put("binding_source", ExpressSourcePolicy.bindingSourceForOwner(provider));
        values.put("waybill", ExpressRepository.clean(result.waybill));
        values.put("phone", ExpressRepository.preferNonEmpty(result.phone, phone));
        values.put("courier_code", ExpressRepository.clean(result.courierCode));
        values.put("company_name", ExpressRepository.clean(result.companyName));
        values.put("status_code", result.semantic.storageCode);
        values.put("status_event_time", result.workerStatus != null ? result.statusEventTime
                : result.semantic == StatusSemantic.UNKNOWN
                && AutomaticOwnershipPolicy.isJingDongSource(result.sourceProvider) ? 0L
                : result.statusEventTime > 0L
                ? result.statusEventTime
                : ExpressSourcePolicy.parseEventTime(result.latestTime));
        values.put("latest_time", ExpressRepository.clean(result.latestTime));
        values.put("latest_detail", ExpressRepository.clean(result.latestDetail));
        values.put("tracks_json", ExpressRepository.clean(result.tracksJson).isEmpty()
                ? "[]" : ExpressRepository.clean(result.tracksJson));
        values.put("source_provider", ExpressRepository.clean(result.sourceProvider));
        long originAt = positiveMinimum(result.listOriginAtMs,
                ExpressTimeline.accountListOriginAtMillis(result.tracksJson));
        try (Cursor previous = db.query(ExpressDatabase.AUTOMATIC_OBSERVATION_TABLE,
                new String[]{"list_origin_at_ms", "tracks_json", "source_provider"},
                "normalized_waybill=? AND owner_provider=? AND binding_generation=?"
                        + " AND record_key=?",
                new String[]{normalized, provider, bindingGeneration, recordKey},
                null, null, null)) {
            if (previous.moveToFirst() && result.sourceProvider.equalsIgnoreCase(
                    ExpressRepository.text(previous, "source_provider"))) {
                originAt = positiveMinimum(originAt, positiveMinimum(ExpressRepository.number(previous, "list_origin_at_ms"),
                        ExpressTimeline.accountListOriginAtMillis(ExpressRepository.text(previous, "tracks_json"))));
            }
        }
        values.put("list_origin_at_ms", originAt);
        values.put("sender_phone", result.senderPhone);
        String routeInterface = ExpressRepository.clean(result.routeInterface);
        String routeCredential = ExpressRepository.preferNonEmpty(
                result.routeCredential,
                CainiaoRoute.isLegacyCredentialedUrl(result.detailUrl)
                        ? result.detailUrl : "");
        if (routeInterface.isEmpty()) {
            routeInterface = CainiaoRoute.interfaceFromToken(result.detailUrl);
        }
        if (routeInterface.isEmpty()) {
            routeInterface = CainiaoRoute.interfaceFromLegacyUrl(result.detailUrl);
        }
        String detailUrl = ExpressSourcePolicy.selectDetailUrl("", result.detailUrl);
        if (CainiaoRoute.isLegacyCredentialedUrl(detailUrl)) {
            detailUrl = CainiaoRoute.token(routeInterface);
        }
        EncryptedExpressFields.Result encryptedRoute =
                EncryptedExpressFields.tryEncode(routeCredential);
        values.put("detail_url", encryptedRoute.available ? detailUrl : "");
        values.put("route_interface", encryptedRoute.available ? routeInterface : "");
        values.put("route_credential", encryptedRoute.available
                ? encryptedRoute.value : "");
        CarrierNormalization normalization = result.carrierNormalization;
        values.put("carrier_standard_code", normalization.standardCode);
        values.put("carrier_display_name", normalization.displayName);
        values.put("carrier_kuaidi100_code", normalization.kuaidi100Code);
        values.put("carrier_is_built_in", normalization.builtIn == null
                ? -1 : normalization.builtIn ? 1 : 0);
        values.put("carrier_table_version", normalization.tableVersion);
        values.put("qualified", 1);
        values.put("observed_at", observedAt);
        if (db.insertWithOnConflict(
                ExpressDatabase.AUTOMATIC_OBSERVATION_TABLE, null, values,
                SQLiteDatabase.CONFLICT_REPLACE) < 0L) {
            throw new IllegalStateException("Automatic observation persistence failed");
        }
        repo.rememberOrderWaybill(db, repo.findRecordRow(db, recordKey, packageOwner));
    }

    long materializeAutomaticPackage(
            SQLiteDatabase db, ExpressItem target, ExpressQueryResult result,
            String phone, String packageOwner, long observedAt,
            boolean preserveSameOwnerRoute) {
        if (target != null && !ExpressSourcePolicy.normalizeWaybill(target.waybill).equals(
                ExpressSourcePolicy.normalizeWaybill(result.waybill))) {
            // Ownership plan T1: a record never rewrites another record's row (an order landing on
            // a waybill row, or on another order's row). Callers select the record's own row; this
            // guard keeps that invariant even for an unforeseen state by giving it a row of its own.
            ExpressLog.write("automatic.record.foreign_row",
                    "rowId", target.rowId, "sourceProvider",
                    ExpressLog.source(result.sourceProvider, false));
            target = null;
            preserveSameOwnerRoute = false;
        }
        return writeAutomaticPackage(db, target, result, phone, packageOwner, observedAt,
                preserveSameOwnerRoute);
    }

    /** The row write itself; only the decision-8 repair calls it directly, to restore a row. */
    long writeAutomaticPackage(
            SQLiteDatabase db, ExpressItem target, ExpressQueryResult result,
            String phone, String packageOwner, long observedAt,
            boolean preserveSameOwnerRoute) {
        String senderPhone = result.senderPhone;
        long originAt = positiveMinimum(result.listOriginAtMs,
                ExpressTimeline.accountListOriginAtMillis(result.tracksJson));
        boolean sameListOwner = target != null && !target.manuallyAdded
                && ExpressSourcePolicy.source(packageOwner).equals(ExpressSourcePolicy.source(
                        target.stateOwner.isEmpty() ? target.source : target.stateOwner))
                && target.sourceProvider.equalsIgnoreCase(result.sourceProvider)
                && ExpressSourcePolicy.normalizeWaybill(target.waybill).equals(
                        ExpressSourcePolicy.normalizeWaybill(result.waybill));
        if (sameListOwner) originAt = positiveMinimum(originAt, positiveMinimum(target.listOriginAtMs,
                ExpressTimeline.accountListOriginAtMillis(target.tracksJson)));
        // A list snapshot belongs to one owner. Provider handoffs must not inherit its origin.
        if (preserveSameOwnerRoute && target != null
                && ExpressSourcePolicy.source(packageOwner).equals(ExpressSourcePolicy.source(
                        target.stateOwner.isEmpty() ? target.source : target.stateOwner))
                && !ExpressRepository.clean(target.sourceProvider).isEmpty()
                && target.sourceProvider.equalsIgnoreCase(ExpressRepository.clean(result.sourceProvider))) {
            originAt = positiveMinimum(originAt, positiveMinimum(target.listOriginAtMs,
                    ExpressTimeline.accountListOriginAtMillis(target.tracksJson)));
            result = mergeSameOwnerFeed(target, result);
        }
        result = repo.cleanJdAutomaticPacket(result, packageOwner, target);
        ContentValues values = new ContentValues();
        if (preserveSameOwnerRoute && ExpressRepositoryProviders.isProjectedJdParcel(target)) {
            // Preserve the read-side correction before replacing the history that proved it.
            values.put("signedRetainedAt", target.signedRetainedAt);
        }
        String courierCode = preserveSameOwnerRoute && target != null
                ? ExpressRepository.preferNonEmpty(result.courierCode, target.courierCode)
                : ExpressRepository.clean(result.courierCode);
        String companyName = preserveSameOwnerRoute && target != null
                ? ExpressRepository.preferNonEmpty(result.companyName, target.companyName)
                : ExpressRepository.clean(result.companyName);
        values.put("subPhone", ExpressRepository.preferNonEmpty(result.phone, phone));
        values.put("senderPhone", senderPhone);
        values.put("listOriginAtMs", originAt);
        values.put("mailNo", ExpressRepository.clean(result.waybill));
        values.put("normalizedMailNo",
                ExpressSourcePolicy.normalizeWaybill(result.waybill));
        values.put("cpCode", courierCode);
        values.put("cpName", companyName);
        CarrierNormalization normalization = result.carrierNormalization;
        // Recognized carrier identity belongs to the waybill, not the account route.
        if (target != null
                && ExpressSourcePolicy.normalizeWaybill(target.waybill).equals(
                        ExpressSourcePolicy.normalizeWaybill(result.waybill))
                && ((target.carrierNormalization.localOutcome()
                        && !normalization.recognized())
                        || (preserveSameOwnerRoute && !normalization.present()))) {
            normalization = target.carrierNormalization;
        }
        values.put("carrierStandardCode", normalization.standardCode);
        values.put("carrierDisplayName", normalization.displayName);
        values.put("carrierKuaidi100Code", normalization.kuaidi100Code);
        values.put("carrierIsBuiltIn", normalization.builtIn == null
                ? -1 : normalization.builtIn ? 1 : 0);
        values.put("carrierTableVersion", normalization.tableVersion);
        values.put("data1", ExpressRepository.clean(result.sourceProvider));
        values.put("data2", CarrierRegistry.localIconUri(
                repo.context,
                normalization.recognized()
                        ? normalization.standardCode : courierCode,
                normalization.recognized()
                        ? normalization.displayName : companyName));
        values.put("data3", "");
        values.put("logsiticsStatus", result.semantic.storageCode);
        values.put("logisticsStatusDesc", result.workerStatus == null ? result.semantic.label : result.workerStatus.text);
        values.put("statusEventTime", result.workerStatus != null ? result.statusEventTime
                : result.semantic == StatusSemantic.UNKNOWN
                && AutomaticOwnershipPolicy.isJingDongSource(result.sourceProvider) ? 0L
                : result.statusEventTime > 0L
                ? result.statusEventTime
                : ExpressSourcePolicy.parseEventTime(result.latestTime));
        values.put("lastLogisticDetail", ExpressRepository.clean(result.latestDetail));
        values.put("logisticsGmtModified", ExpressRepository.clean(result.latestTime));
        values.put("packageDyn", ExpressRepository.clean(result.tracksJson).isEmpty()
                ? "[]" : ExpressRepository.clean(result.tracksJson));
        String normalizedOwner = ExpressSourcePolicy.source(packageOwner);
        values.put("stateOwner", normalizedOwner);
        values.put("fromCp", normalizedOwner);

        String currentRoute = preserveSameOwnerRoute && target != null
                ? target.detailUrl : "";
        String selectedRoute = ExpressSourcePolicy.selectDetailUrl(
                currentRoute, result.detailUrl);
        String incomingCredential = ExpressRepository.preferNonEmpty(
                result.routeCredential,
                CainiaoRoute.isLegacyCredentialedUrl(result.detailUrl)
                        ? result.detailUrl : "");
        boolean sameTargetCredential = preserveSameOwnerRoute && target != null
                && target.routeCredentialAvailable
                && ExpressRepository.clean(target.routeCredential).equals(ExpressRepository.clean(incomingCredential));
        EncryptedExpressFields.Result encryptedRoute = sameTargetCredential
                ? EncryptedExpressFields.Result.available("")
                : EncryptedExpressFields.tryEncode(incomingCredential);
        boolean incomingSelected = !selectedRoute.isEmpty()
                && selectedRoute.equals(result.detailUrl);
        if (incomingSelected && !incomingCredential.isEmpty() && !sameTargetCredential && !encryptedRoute.available) {
            selectedRoute = currentRoute;
            incomingSelected = false;
        }
        String routeInterface = incomingSelected ? ExpressRepository.clean(result.routeInterface)
                : preserveSameOwnerRoute && target != null ? target.routeInterface : "";
        if (routeInterface.isEmpty()) {
            routeInterface = CainiaoRoute.interfaceFromToken(selectedRoute);
        }
        if (routeInterface.isEmpty()) {
            routeInterface = CainiaoRoute.interfaceFromLegacyUrl(selectedRoute);
        }
        values.put("moreInfoUrl", selectedRoute);
        values.put("routeOwner", selectedRoute.isEmpty() ? "" : normalizedOwner);
        values.put("routeInterface", routeInterface);
        if (incomingSelected && !sameTargetCredential && encryptedRoute.available) {
            values.put("routeCredential", encryptedRoute.value);
        } else if (!preserveSameOwnerRoute || selectedRoute.isEmpty()) {
            values.put("routeCredential", "");
        }
        values.put("projectionRetryAt", 0L);
        values.put("projectionRetryRoute", "");
        values.put("canShow", 1);
        values.put("isDeleted", 0);
        values.put("updatedAt", observedAt);

        long persistedRowId;
        if (target == null) {
            long inserted = db.insertOrThrow(
                    ExpressDatabase.EXPRESS_TABLE, null, values);
            if (inserted <= 0L) {
                throw new IllegalStateException("Automatic owner persistence failed");
            }
            persistedRowId = inserted;
        } else {
            int changed = db.update(
                    ExpressDatabase.EXPRESS_TABLE, values, "_id=?",
                    new String[]{Long.toString(target.rowId)});
            if (changed != 1) throw new IllegalStateException("Automatic owner changed");
            persistedRowId = target.rowId;
        }
        ExpressRepository.putLedger(db, persistedRowId, LEDGER_FEED_STATUS_STRUCTURED,
                result.structuredStatusEvidence ? "1" : "0");
        return persistedRowId;
    }

    static long positiveMinimum(long left, long right) {
        return left > 0L && right > 0L ? Math.min(left, right) : Math.max(left, right);
    }

    static ExpressQueryResult mergeSameOwnerFeed(ExpressItem target, ExpressQueryResult result) {
        if (target == null || result == null) return result;
        if (!ExpressSourcePolicy.normalizeWaybill(target.waybill).equals(
                ExpressSourcePolicy.normalizeWaybill(result.waybill))) return result;
        if ("interface5".equals(ExpressSourcePolicy.bindingSourceForOwner(
                target.stateOwner.isEmpty() ? target.source : target.stateOwner))) {
            WorkerStatusProjection oldStatus = WorkerStatusProjection.cached(target.tracksJson);
            long previousStatusAt = target.statusEventTime > 0L ? target.statusEventTime
                    : oldStatus == null && target.sourceSemantic.terminal() ? ExpressTimeline.parseTime(target.latestTime) : 0L;
            long now = System.currentTimeMillis();
            boolean frozen = target.sourceSemantic == StatusSemantic.COMPLETED
                    ? ExpressLifecycleTimes.signedEvidenceAt(target, null, now) > 0L
                    : target.sourceSemantic == StatusSemantic.CANCELLED && previousStatusAt > 0L && previousStatusAt <= now;
            long oldEvent = Math.max(previousStatusAt, ExpressTimeline.parseTime(target.latestTime));
            long nextEvent = Math.max(result.statusEventTime, ExpressTimeline.parseTime(result.latestTime));
            boolean acceptsState = !frozen && result.semantic != StatusSemantic.UNKNOWN
                    && (target.sourceSemantic == StatusSemantic.UNKNOWN
                    || result.statusEventTime >= target.statusEventTime
                    && ExpressSourcePolicy.shouldApplyState(target.stateOwner,
                            target.sourceSemantic, target.statusEventTime, target.stateOwner,
                            result.semantic, result.statusEventTime));
            if (!frozen && result.semantic == target.sourceSemantic && oldStatus != null
                    && oldStatus.matches(target.sourceSemantic, target.statusEventTime)
                    && oldStatus.priority != WorkerStatusProjection.priority(result)) {
                acceptsState = WorkerStatusProjection.priority(result) > oldStatus.priority;
            }
            boolean orderRegression = target.isAccountOrder() && !target.projectedWaybill.isEmpty()
                    && result.semantic == StatusSemantic.ORDERED
                    && target.sourceSemantic != StatusSemantic.UNKNOWN && target.sourceSemantic != StatusSemantic.ORDERED;
            boolean headline = !frozen && !orderRegression
                    && !result.latestDetail.isEmpty()
                    && !ExpressStatusNormalizer.isProviderErrorDetail(result.latestDetail)
                    && (ExpressTimeline.parseTime(result.latestTime) >= ExpressTimeline.parseTime(target.latestTime)
                    || ExpressStatusNormalizer.isHeadlinePlaceholder(target.latestDetail, target.sourceSemantic));
            return new ExpressQueryResult(result.waybill, result.courierCode, result.companyName,
                    acceptsState ? result.semantic : target.sourceSemantic,
                    acceptsState ? result.statusEventTime : previousStatusAt,
                    headline ? result.latestTime : target.latestTime,
                    headline ? result.latestDetail : target.latestDetail,
                    WorkerStatusProjection.attach(
                            !frozen && !orderRegression && nextEvent >= oldEvent ? result.tracksJson : target.tracksJson,
                            acceptsState ? result.workerStatus : WorkerStatusProjection.cached(target.tracksJson)),
                    result.detailUrl, result.phone, result.timelineProvider, result.routeInterface,
                    result.routeCredential, result.sourceProvider, result.carrierNormalization)
                    .withCarrierIdentityEvidence(result.carrierIdentityEvidence)
                    .withManualStatusEvidence(
                            acceptsState ? result.statusDescription : target.statusDescription,
                            acceptsState ? result.structuredStatusEvidence
                                    : target.statusStructured || target.sourceStatusStructured)
                    .withAccountListMetadata(result.senderPhone, positiveMinimum(target.listOriginAtMs,
                            positiveMinimum(result.listOriginAtMs,
                                    ExpressTimeline.accountListOriginAtMillis(target.tracksJson))));
        }
        ExpressQueryResult existing = new ExpressQueryResult(
                target.waybill, target.courierCode, target.companyName, target.semantic,
                target.latestTime, target.latestDetail, target.tracksJson);
        if (!Kuaidi100TimelinePolicy.hasTimedTracking(existing)) return result;
        long existingLatest = Kuaidi100TimelinePolicy.latestTimedEventMillis(existing);
        long incomingLatest = Kuaidi100TimelinePolicy.latestTimedEventMillis(result);
        if (incomingLatest <= 0L) {
            incomingLatest = result.statusEventTime > 0L ? result.statusEventTime
                    : ExpressSourcePolicy.parseEventTime(result.latestTime);
        }
        int existingCount = Kuaidi100TimelinePolicy.timedTrackCount(existing);
        int incomingCount = Kuaidi100TimelinePolicy.timedTrackCount(result);
        // 摘要更新（更晚的事件）照常覆盖头条；只有摘要不比行新、节点又更少时才保住行上的详情。
        if (incomingLatest > existingLatest || incomingCount >= existingCount) {
            return withMergedSourceHistory(sourcePackage(target), result);
        }
        String tracks = ExpressTimeline.mergeJson(target.tracksJson, result.tracksJson);
        long statusEventTime = result.workerStatus != null ? result.statusEventTime
                : target.statusEventTime > 0L ? target.statusEventTime : existingLatest;
        tracks = WorkerStatusProjection.attach(tracks, result.workerStatus);
        // 状态跟着摘要走（终态等结构化状态是摘要给的），头条/时间/节点保留详情。
        return new ExpressQueryResult(
                result.waybill, result.courierCode, result.companyName, result.semantic,
                statusEventTime, target.latestTime, target.latestDetail, tracks,
                result.detailUrl, result.phone, result.timelineProvider,
                result.routeInterface, result.routeCredential, result.sourceProvider,
                result.carrierNormalization)
                .withCarrierIdentityEvidence(result.carrierIdentityEvidence)
                .withManualStatusEvidence(
                        result.statusDescription, result.structuredStatusEvidence);
    }

    static boolean shouldMergeRouteLessInterface5History(
            ExpressItem previous, String currentOwner, String incomingOwner,
            ExpressQueryResult refreshed) {
        if (previous == null || refreshed == null || previous.manuallyAdded
                || previous.isInterface5ShunFengSource()
                || previous.usesInterface5AccountTimeline()
                || !ExpressSourcePolicy.SOURCE_INTERFACE5.equals(incomingOwner)
                || !ExpressSourcePolicy.SOURCE_INTERFACE5.equals(
                        ExpressSourcePolicy.source(currentOwner))
                || !ExpressRepository.clean(previous.detailUrl).isEmpty()
                || !ExpressRepository.clean(refreshed.detailUrl).isEmpty()) return false;
        String cachedProvider = ExpressRepository.clean(previous.sourceProvider);
        String refreshedProvider = ExpressRepository.clean(refreshed.sourceProvider);
        return !cachedProvider.isEmpty() && !refreshedProvider.isEmpty()
                && cachedProvider.equalsIgnoreCase(refreshedProvider);
    }

    static boolean sourceProviderCompatible(
            String owner, String cached, String refreshed) {
        String cachedProvider = ExpressRepository.clean(cached);
        String refreshedProvider = ExpressRepository.clean(refreshed);
        if (ExpressSourcePolicy.SOURCE_INTERFACE5.equals(
                ExpressSourcePolicy.source(owner))) {
            return !cachedProvider.isEmpty() && !refreshedProvider.isEmpty()
                    && cachedProvider.equalsIgnoreCase(refreshedProvider);
        }
        return cachedProvider.isEmpty() || refreshedProvider.isEmpty()
                || cachedProvider.equalsIgnoreCase(refreshedProvider);
    }

    /** Feed increments preserve incoming presentation and union only their own history. */
    static ExpressQueryResult withMergedSourceHistory(
            ExpressQueryResult cached, ExpressQueryResult refreshed) {
        if (cached == null || refreshed == null) return refreshed;
        return new ExpressQueryResult(
                refreshed.waybill, refreshed.courierCode, refreshed.companyName,
                refreshed.semantic, refreshed.statusEventTime,
                refreshed.latestTime, refreshed.latestDetail,
                WorkerStatusProjection.attach(ExpressTimeline.mergeJson(cached.tracksJson, refreshed.tracksJson),
                        refreshed.workerStatus),
                refreshed.detailUrl, refreshed.phone, refreshed.timelineProvider,
                refreshed.routeInterface, refreshed.routeCredential,
                refreshed.sourceProvider, refreshed.carrierNormalization)
                .withCarrierIdentityEvidence(refreshed.carrierIdentityEvidence)
                .withManualStatusEvidence(
                        refreshed.statusDescription, refreshed.structuredStatusEvidence);
    }

    static ExpressQueryResult sourcePackage(ExpressItem value) {
        if (value == null) return null;
        String owner = value.stateOwner.isEmpty() ? value.source : value.stateOwner;
        return new ExpressQueryResult(
                value.waybill, value.courierCode, value.companyName,
                value.sourceSemantic, value.statusEventTime,
                value.latestTime, value.latestDetail, value.tracksJson,
                value.detailUrl, value.phone,
                ExpressSourcePolicy.bindingSourceForOwner(owner), value.routeInterface,
                value.routeCredential, value.sourceProvider, value.carrierNormalization)
                .withAccountListMetadata(value.senderPhone, value.listOriginAtMs);
    }
}

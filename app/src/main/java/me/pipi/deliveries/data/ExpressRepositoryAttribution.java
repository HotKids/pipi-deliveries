package me.pipi.deliveries.data;

import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import java.util.ArrayList;
import java.util.List;
import java.util.function.Function;
import java.util.function.Supplier;
import me.pipi.deliveries.data.ExpressRepository.AutomaticObservation;
import me.pipi.deliveries.data.ExpressRepository.AutomaticOwnershipState;
import me.pipi.deliveries.data.ExpressRepository.OwnerAttribution;
import me.pipi.deliveries.data.ExpressRepository.TimelineProjection;
import me.pipi.deliveries.data.ExpressRepository.VisibleProjectionSidecars;
import me.pipi.deliveries.model.ExpressItem;
import me.pipi.deliveries.model.ExpressQueryResult;
import me.pipi.deliveries.model.ExpressStatusNormalizer;
import me.pipi.deliveries.model.ExpressTimeline;
import me.pipi.deliveries.model.StatusSemantic;
import me.pipi.deliveries.model.WorkerStatusProjection;
import org.json.JSONObject;

final class ExpressRepositoryAttribution {
    private final ExpressRepository repo;

    ExpressRepositoryAttribution(ExpressRepository repo) {
        this.repo = repo;
    }

    static String queryPresentationKey(ExpressQueryResult previous, ExpressQueryResult incoming) {
        ExpressTimeline.Track latest = latestTimedTrack(incoming);
        String time = latest == null ? "" : latest.time;
        String detail = latest == null ? "" : latest.detail;
        if (previous != null && ExpressSourcePolicy.parseEventTime(previous.latestTime)
                >= ExpressSourcePolicy.parseEventTime(time)) {
            time = previous.latestTime;
            detail = previous.latestDetail;
        }
        boolean status = incoming.structuredStatusEvidence && incoming.semantic != StatusSemantic.UNKNOWN
                && incoming.statusEventTime > 0L;
        ExpressQueryResult statusOwner = status ? incoming : previous;
        if (previous != null && previous.structuredStatusEvidence
                && (!status || previous.statusEventTime >= incoming.statusEventTime
                || previous.semantic.terminal() && !incoming.semantic.terminal())) statusOwner = previous;
        if (previous != null && status && previous.structuredStatusEvidence
                && previous.semantic == incoming.semantic
                && WorkerStatusProjection.priority(previous) != WorkerStatusProjection.priority(incoming)) {
            statusOwner = WorkerStatusProjection.priority(previous) > WorkerStatusProjection.priority(incoming)
                    ? previous : incoming;
        }
        if (AutomaticOwnershipPolicy.isJingDongSource(incoming.sourceProvider)
                && incoming.semantic == StatusSemantic.COMPLETED
                && previous != null && previous.semantic == StatusSemantic.COMPLETED
                && previous.structuredStatusEvidence && previous.statusEventTime > 0L
                && previous.statusEventTime <= System.currentTimeMillis()) statusOwner = previous;
        return new org.json.JSONArray(java.util.Arrays.asList(time, detail,
                statusOwner == null ? "" : statusOwner.semantic.storageCode,
                statusOwner == null ? 0L : statusOwner.statusEventTime,
                statusOwner != null && statusOwner.structuredStatusEvidence,
                statusOwner == null ? "" : statusOwner.statusDescription,
                statusOwner == null || statusOwner.workerStatus == null
                        ? org.json.JSONObject.NULL : statusOwner.workerStatus.toJson(),
                new org.json.JSONArray(java.util.Arrays.asList(incoming.courierCode, incoming.companyName,
                        incoming.semantic.storageCode, incoming.statusEventTime, incoming.latestTime,
                        incoming.latestDetail, incoming.tracksJson, incoming.statusDescription,
                        incoming.structuredStatusEvidence, incoming.workerStatus == null
                        ? org.json.JSONObject.NULL : incoming.workerStatus.toJson())))).toString();
    }

    static ExpressQueryResult queryPresentation(ExpressQueryResult query, String value) {
        if (query == null || value == null || value.isEmpty()) return null;
        try {
            org.json.JSONArray fields = new org.json.JSONArray(value);
            String time = fields.getString(0);
            String detail = fields.getString(1);
            String tracks = new org.json.JSONArray().put(new org.json.JSONObject()
                    .put("time", time).put("context", detail)).toString();
            return new ExpressQueryResult(query.waybill, query.courierCode, query.companyName,
                    StatusSemantic.fromStored(fields.getString(2), ""), fields.getLong(3),
                    time, detail, tracks, "", "", TimelineSlot.V5_QUERY, "", "", "")
                    .withManualStatusEvidence(fields.getString(5), fields.getBoolean(4))
                    .withWorkerStatus(WorkerStatusProjection.read(new org.json.JSONObject()
                            .put("normalizedStatus", fields.optJSONObject(6))));
        } catch (org.json.JSONException invalid) {
            return null;
        }
    }

    static ExpressQueryResult accountQueryPresentation(SQLiteDatabase db, String waybill) {
        try (Cursor cursor = db.query(ExpressDatabase.ACCOUNT_V5_TIMELINE_TABLE,
                null, "normalized_waybill=?", new String[]{ExpressSourcePolicy.normalizeWaybill(waybill)},
                null, null, null, "1")) {
            return cursor.moveToFirst() ? queryPresentation(ExpressRepository.timeline(cursor, TimelineSlot.V5_QUERY),
                    ExpressRepository.text(cursor, "owner_presentation")) : null;
        }
    }

    /** The retained global history and the current attributed packet have separate lifetimes. */
    static ExpressQueryResult accountQueryPacket(SQLiteDatabase db, String waybill) {
        try (Cursor cursor = db.query(ExpressDatabase.ACCOUNT_V5_TIMELINE_TABLE,
                null, "normalized_waybill=?", new String[]{ExpressSourcePolicy.normalizeWaybill(waybill)},
                null, null, null, "1")) {
            return cursor.moveToFirst() ? accountQueryPacket(cursor) : null;
        }
    }

    static ExpressQueryResult accountQueryPacket(Cursor cursor) {
        return accountQueryPacket(ExpressRepository.timeline(cursor, TimelineSlot.V5_QUERY), ExpressRepository.text(cursor, "owner_presentation"));
    }

    static ExpressQueryResult accountQueryPacket(
            ExpressQueryResult retained, String rawOwnerPresentation) {
        if (retained == null) return null;
        try {
            org.json.JSONArray fields = new org.json.JSONArray(ExpressRepository.clean(rawOwnerPresentation));
            // Older attributed caches predate packet isolation; their original same-owner history remains valid.
            if (fields.length() < 8) return retained;
            org.json.JSONArray packet = fields.getJSONArray(7);
            return new ExpressQueryResult(retained.waybill, packet.getString(0), packet.getString(1),
                    StatusSemantic.fromStored(packet.getString(2), ""), packet.getLong(3), packet.getString(4),
                    packet.getString(5), packet.getString(6), "", "", TimelineSlot.V5_QUERY, "", "", "")
                    .withManualStatusEvidence(packet.getString(7), packet.getBoolean(8))
                    .withWorkerStatus(WorkerStatusProjection.read(new org.json.JSONObject()
                            .put("normalizedStatus", packet.optJSONObject(9))));
        } catch (org.json.JSONException invalid) {
            return retained;
        }
    }

    static ExpressQueryResult ownedAccountQuery(SQLiteDatabase db, ExpressItem owner, String waybill) {
        return ownedAccountQuery(db, owner, waybill, null);
    }

    static ExpressQueryResult ownedAccountQuery(
            SQLiteDatabase db, ExpressItem owner, String waybill, VisibleProjectionSidecars sidecars) {
        String normalized = ExpressSourcePolicy.normalizeWaybill(waybill);
        if (sidecars != null && sidecars.interface5Owners != null && sidecars.interface5Packets != null
                && (sidecars.fullTablePreloaded || sidecars.interface5Packets.containsKey(normalized))) {
            OwnerAttribution stored = sidecars.interface5Owners.get(normalized);
            return stored != null && stored.equals(queryOwnerAttribution(db, owner, sidecars))
                    ? sidecars.interface5Packets.get(normalized) : null;
        }
        OwnerAttribution stored = accountQueryOwner(db, waybill);
        return stored != null && stored.equals(queryOwnerAttribution(db, owner, sidecars))
                ? accountQueryPacket(db, waybill) : null;
    }

    /** Account detail belongs to its live row and binding even before automatic ownership qualifies. */
    static OwnerAttribution queryOwnerAttribution(SQLiteDatabase db, ExpressItem owner) {
        return queryOwnerAttribution(db, owner, null);
    }

    static OwnerAttribution queryOwnerAttribution(
            SQLiteDatabase db, ExpressItem owner, VisibleProjectionSidecars sidecars) {
        if (owner == null || owner.manuallyAdded || !ExpressRepositoryDetailRefresh.isInterface5Automatic(owner)) return null;
        String ownerSource = ExpressSourcePolicy.source(owner.stateOwner.isEmpty() ? owner.source : owner.stateOwner);
        ExpressItem preloadedRaw = sidecars != null ? sidecars.rawsByRowId.get(owner.rowId) : null;
        if (preloadedRaw != null) {
            String storedSource = preloadedRaw.stateOwner.isEmpty() ? preloadedRaw.source : preloadedRaw.stateOwner;
            if (!ExpressSourcePolicy.normalizeWaybill(preloadedRaw.waybill).equals(
                    ExpressSourcePolicy.normalizeWaybill(owner.waybill))
                    || !ownerSource.equals(ExpressSourcePolicy.source(storedSource))
                    || !owner.sourceProvider.equals(ExpressRepository.clean(preloadedRaw.sourceProvider))
                    || !ExpressRepository.normalizePhoneDigits(owner.phone).equals(ExpressRepository.normalizePhoneDigits(preloadedRaw.phone))) {
                return null;
            }
        } else {
            try (Cursor cursor = db.query(ExpressDatabase.EXPRESS_TABLE,
                    new String[]{"mailNo", "fromCp", "stateOwner", "data1", "subPhone"},
                    "_id=? AND isDeleted=0", new String[]{Long.toString(owner.rowId)}, null, null, null, "1")) {
                if (!cursor.moveToFirst()) return null;
                String storedSource = ExpressRepository.clean(cursor.getString(2)).isEmpty() ? cursor.getString(1) : cursor.getString(2);
                if (!ExpressSourcePolicy.normalizeWaybill(cursor.getString(0)).equals(
                        ExpressSourcePolicy.normalizeWaybill(owner.waybill))
                        || !ownerSource.equals(ExpressSourcePolicy.source(storedSource))
                        || !owner.sourceProvider.equals(ExpressRepository.clean(cursor.getString(3)))
                        || !ExpressRepository.normalizePhoneDigits(owner.phone).equals(ExpressRepository.normalizePhoneDigits(cursor.getString(4)))) return null;
            }
        }
        String identity = sidecars != null && sidecars.fullTablePreloaded
                ? sidecars.automaticIdentity(owner.waybill, ownerSource)
                : ExpressRepositoryOwnership.automaticIdentity(db, owner.waybill, ownerSource);
        if (!ExpressSourcePolicy.normalizeWaybill(identity).equals(
                ExpressSourcePolicy.normalizeWaybill(owner.displayWaybill()))) return null;
        OwnerAttribution established = ExpressRepositoryOwnership.currentOwnerAttribution(db, owner, sidecars);
        if (established != null) return established;
        AutomaticOwnershipState state = sidecars != null && sidecars.fullTablePreloaded
                ? sidecars.ownershipByWaybill.get(identity)
                : ExpressRepositoryOwnership.automaticOwnershipState(db, identity);
        if (state != null && state.ownerRowId > 0L) return null;
        String generation = sidecars != null && sidecars.fullTablePreloaded
                ? sidecars.bindingGeneration(db, owner.phone, "interface5")
                : ExpressRepository.bindingGeneration(db, owner.phone, "interface5");
        return generation.isEmpty() ? null : new OwnerAttribution(owner.rowId,
                ExpressSourcePolicy.normalizeWaybill(owner.displayWaybill()), ownerSource,
                owner.sourceProvider, "interface5", generation);
    }

    static OwnerAttribution accountQueryOwner(SQLiteDatabase db, String waybill) {
        try (Cursor cursor = db.query(ExpressDatabase.ACCOUNT_V5_TIMELINE_TABLE,
                new String[]{"owner_attribution"}, "normalized_waybill=?",
                new String[]{ExpressSourcePolicy.normalizeWaybill(waybill)}, null, null, null, "1")) {
            return cursor.moveToFirst() ? OwnerAttribution.fromQueryKey(cursor.getString(0)) : null;
        }
    }

    ExpressItem projectManualTimeline(ExpressItem owner) {
        return projectManualTimelineProjection(owner).item;
    }

    TimelineProjection projectManualTimelineProjection(ExpressItem owner) {
        if (owner == null) return ExpressRepositoryList.feedProjection(null);
        SQLiteDatabase db = repo.database();
        ArrayList<ManualTimelineAuthorityPolicy.Candidate> candidates =
                ExpressRepositoryDetails.manualTimelineCandidates(db, owner);
        return projectManualTimelineForOwner(db, owner, candidates,
                repo.accountTimeline(owner.waybill, "interface5"),
                () -> detailQuery(db, owner, key -> ExpressRepository.timeline(
                        db, ExpressDatabase.ACCOUNT_V5_TIMELINE_TABLE, key, TimelineSlot.V5_QUERY), null),
                null);
    }

    ExpressItem projectTimelineAuthorities(ExpressItem owner) {
        return projectTimelineProjection(owner).item;
    }

    TimelineProjection projectTimelineProjection(ExpressItem owner) {
        if (owner == null) return ExpressRepositoryList.feedProjection(null);
        if (owner != null && repo.isAutomaticDisplayFrozen(owner.rowId)) {
            TimelineProjection frozen = projectFrozenTimelineAuthorities(owner);
            return frozen.withItem(frozen.item
                    .withAccountListMetadata(owner.senderPhone, owner.listOriginAtMs, owner.sender)
                    .withSourceStatusStructured(owner.sourceStatusStructured));
        }
        ExpressQueryResult query = owner == null ? null : repo.accountTimeline(owner.waybill, "interface5");
        TimelineProjection presented = projectManualTimelineProjection(owner);
        OwnerAttribution cachedOwner = owner == null ? null : accountQueryOwner(repo.database(), owner.waybill);
        boolean sameAccount = cachedOwner != null && cachedOwner.equals(queryOwnerAttribution(repo.database(), owner));
        TimelineProjection result = adoptAttachedCarrierStatus(repo.database(), restoreAccountActivity(presented,
                sameAccount ? accountQueryPresentation(repo.database(), owner.waybill) : query, query, sameAccount));
        ExpressItem projectedItem = repo.suppressRejectedCainiaoFirstHeadline(
                repo.database(), owner, result.item
                        .withAccountListMetadata(owner.senderPhone, owner.listOriginAtMs, owner.sender)
                        .withSourceStatusStructured(owner.sourceStatusStructured),
                null);
        return result.withItem(projectedItem);
    }

    /**
     * Replays only the completed package that caused a JD-source display freeze.
     *
     * <p>用户定 2026-09-24：find() 和通知跟列表用同一个表头（过期、隐藏读的也是这个单行投影），所以签收冻结的行
     * 在这里也套签收头条的例外，候选和 v5_query 的取法与列表的冻结路径（带 sidecars 的重载）相同。</p>
     */
    private TimelineProjection projectFrozenTimelineAuthorities(ExpressItem owner) {
        if (owner == null) return ExpressRepositoryList.feedProjection(null);
        if (owner.semantic == StatusSemantic.COMPLETED
                || owner.sourceSemantic == StatusSemantic.COMPLETED) {
            SQLiteDatabase db = repo.database();
            ExpressTimeline.Track detail = jingDongDetailHeadlineAheadOfFeed(owner, owner,
                    () -> repo.eligibleManualCandidates(owner, ExpressRepositoryDetails.manualTimelineCandidates(db, owner)),
                    () -> detailQuery(db, owner, key -> ExpressRepository.timeline(
                            db, ExpressDatabase.ACCOUNT_V5_TIMELINE_TABLE, key, TimelineSlot.V5_QUERY), null));
            return ExpressRepositoryList.feedProjection(owner).withHeadline(detail);
        }
        ManualTimelineAuthorityPolicy.Candidate manualAuthority =
                completedCandidate(repo.manualTimelineAuthority(
                        repo.database(), owner));
        return projectManualTimelineProjection(owner, manualAuthority, null, manualAuthority);
    }

    TimelineProjection projectTimelineProjection(
            SQLiteDatabase db, ExpressItem owner, VisibleProjectionSidecars sidecars) {
        if (owner == null) return ExpressRepositoryList.feedProjection(null);
        ExpressQueryResult query = sidecars.interface5Timelines.get(
                ExpressSourcePolicy.normalizeWaybill(owner.waybill));
        TimelineProjection presented = projectManualTimelineForOwner(db, owner,
                sidecars.manualTimelines.get(manualTimelineKey(owner)), query,
                () -> detailQuery(db, owner, sidecars.interface5Timelines::get, sidecars),
                sidecars);
        OwnerAttribution cachedOwner = sidecars.interface5Owners.get(
                ExpressSourcePolicy.normalizeWaybill(owner.waybill));
        boolean sameAccount = cachedOwner != null && cachedOwner.equals(
                queryOwnerAttribution(db, owner, sidecars));
        TimelineProjection result = adoptAttachedCarrierStatus(db, restoreAccountActivity(presented,
                sameAccount ? sidecars.interface5Presentations.get(
                ExpressSourcePolicy.normalizeWaybill(owner.waybill)) : query, query, sameAccount),
                sidecars);
        ExpressItem projectedItem = repo.suppressRejectedCainiaoFirstHeadline(
                db, owner, result.item
                        .withAccountListMetadata(owner.senderPhone, owner.listOriginAtMs, owner.sender)
                        .withSourceStatusStructured(owner.sourceStatusStructured),
                sidecars);
        return result.withItem(projectedItem);
    }

    /**
     * {@code query} 是按行上 waybill（订单行就是订单号）存的那份，状态仲裁和空 feed 的展示照旧用它；
     * {@code detailQuery} 只给下面签收头条的例外，取法与详情页相同（见 {@link #detailQuery}）。
     */
    private TimelineProjection projectManualTimelineForOwner(
            SQLiteDatabase db,
            ExpressItem owner,
            List<ManualTimelineAuthorityPolicy.Candidate> stored,
            ExpressQueryResult query,
            Supplier<ExpressQueryResult> detailQuery,
            VisibleProjectionSidecars sidecars) {
        List<ManualTimelineAuthorityPolicy.Candidate> candidates = repo.eligibleManualCandidates(owner, stored);
        String preferred = ExpressRepository.preferredDetailProvider(owner);
        ManualTimelineAuthorityPolicy.Candidate statusPresentation =
                ManualTimelineAuthorityPolicy.selectForOwner(candidates, owner.manuallyAdded, preferred);
        ManualTimelineAuthorityPolicy.Candidate displayed = owner.isShunFengSource()
                || ExpressRepository.isAutomaticAccountOwner(owner.stateOwner.isEmpty() ? owner.source : owner.stateOwner)
                && !Kuaidi100TimelinePolicy.hasTimedTracking(ExpressRepositoryMerge.sourcePackage(owner))
                ? repo.selectDetailTimeline(owner, candidates, query, 1L) : null;
        if (owner.isShunFengSource() && displayed != null) {
            owner = sfAcceptedOwner(owner, candidates, preferred);
            statusPresentation = sfPresentation(owner, displayed, candidates);
        }
        ManualTimelineAuthorityPolicy.Candidate statusAuthority =
                selectStatusAuthority(db, owner, candidates, query, statusPresentation, sidecars);
        TimelineProjection presented = projectManualTimelineProjection(owner,
                displayed == null ? statusPresentation : displayed, statusAuthority, statusPresentation);
        if (displayed != null) return presented;
        ExpressTimeline.Track detail =
                jingDongDetailHeadlineAheadOfFeed(owner, presented.item, () -> candidates, detailQuery);
        return presented.withHeadline(detail);
    }

    /**
     * 详情页 manualDetailTimelineAuthority 取 v5_query 的同一种办法：先按列表上的号（投影后是承运商运单号），
     * 那份没有带时间的节点再按订单号。按订单号存的那份运单号是订单号，拿去详情选包会被判 waybill_mismatch，
     * 所以签收头条的例外不能用它（2026-09-24）。{@code byNormalizedWaybill} 的键是规范化后的号。
     */
    ExpressQueryResult detailQuery(
            SQLiteDatabase db,
            ExpressItem owner,
            Function<String, ExpressQueryResult> byNormalizedWaybill,
            VisibleProjectionSidecars sidecars) {
        if (!ExpressRepositoryDetailRefresh.isInterface5Automatic(owner)) return null;
        for (String identity : new String[]{owner.displayWaybill(), owner.waybill}) {
            ExpressQueryResult query = byNormalizedWaybill.apply(
                    ExpressSourcePolicy.normalizeWaybill(identity));
            query = query == null ? null : ownedAccountQuery(db, owner, query.waybill, sidecars);
            if (Kuaidi100TimelinePolicy.hasTimedTracking(ExpressRepositoryProviders.cleanJdTimeline(query, owner))) return query;
        }
        return null;
    }

    /**
     * 列表归 feed 的一个窄口子（2026-09-24，问题 3，与 iOS jingDongDetailHeadlineAheadOfFeed、Pipi 同口径）：
     * 京东列表的完成事件常是被拦掉的评价文案，或者根本不带节点，首页能显示的最新一条就停在更早的
     * 「派送中」，于是「已签收」配「派送中」，而详情选中的包（京粉页）里有签收节点。只在「结构化状态
     * 已签收、首页表头不晚于完成时间（用户 2026-10-01「改成「不晚于」」，原为「早于」）、详情排第一的包有比
     * 表头更新的节点」时，表头换成那个包里最新的有效节点；其它情况仍由 feed 定。
     *
     * <p>只认轨迹、不读包上存的 latestTime/latestDetail：同源增量合并两个不带状态的包时沿用旧包的这两个字段，
     * Fold7 2026-09-24 京粉页重抓后 1906 的首页表头因此倒退到 09-22 22:12。</p>
     *
     * <p>「详情排第一的包」与详情同一套候选、同一份 v5_query（{@link #detailQuery}）；候选和 query
     * 只在前面几条都满足时才读。</p>
     */
    private ExpressTimeline.Track jingDongDetailHeadlineAheadOfFeed(
            ExpressItem owner, ExpressItem presented,
            Supplier<List<ManualTimelineAuthorityPolicy.Candidate>> candidates,
            Supplier<ExpressQueryResult> detailQuery) {
        if (owner == null || presented == null || owner.manuallyAdded || !owner.isJingDongSource()
                || owner.semantic != StatusSemantic.COMPLETED) return null;
        WorkerStatusProjection projected = WorkerStatusProjection.cached(owner.tracksJson);
        if (projected == null || !projected.structured
                || !projected.matches(owner.semantic, owner.statusEventTime)) return null;
        // 用户 2026-09-27「这个已完成只能当作临时轨迹，打开详情页时签收轨迹可以覆盖列表页头条轨迹」「要求」，2026-09-28
        // 「改成严格晚于」（原为「不早于账号最后一条」）：表头是留作第一条签收的评价时，只有账号两个包里最新的非评价节点（B）
        // 不晚于结构化完成时间（用户 2026-10-01「除了 13 14 16 17 其他都做」批准这一支也改成「不晚于」，原为完成时间晚于
        // B）、详情排第一的包不是这个账号自己的包（feed、v5_query）、在结构化完成时间当时或之后抓到（与签收缺口「这一次完成已抓过京粉页」
        // 同一口径），而且它最新的非评价节点严格晚于 B，表头才换成那个节点；否则留着评价。
        if (presented.latestDetail.indexOf('评') >= 0 && ExpressRepositoryProviders.isProjectedJdParcel(owner)
                && JingDongOrderCompletionPolicy.matches(presented.latestDetail,
                owner.isAccountOrder() ? owner.waybill : "")) {
            // 与选包同一个完成时钟：这一行存下的结构化签收时间。
            long completedAt = ExpressRepositoryProviders.storedSignedAt(owner);
            ExpressQueryResult query = detailQuery.get();
            long accountLatest = Math.max(ExpressRepositoryProviders.newestNonReviewAt(owner, ExpressRepositoryMerge.sourcePackage(owner)),
                    ExpressRepositoryProviders.newestNonReviewAt(owner, query));
            // 用户 2026-10-01：B 可以与完成时间相同；没有完成时间照旧不算（与下面非评价一支同一个零值守卫）。
            if (completedAt <= 0L || completedAt < accountLatest) return null;
            ManualTimelineAuthorityPolicy.Candidate top = repo.selectDetailTimeline(owner, candidates.get(), query, 1L);
            if (top == null || TimelineSlot.isAccount(top.provider) || top.successAt < completedAt) return null;
            ExpressTimeline.Track newest = latestTimedTrack(ExpressRepository.withoutShoppingReviews(owner, top.result));
            long newestAt = newest == null ? 0L : ExpressSourcePolicy.parseEventTime(newest.time);
            return newestAt > 0L && newestAt > accountLatest ? newest : null;
        }
        long headlineAt = ExpressSourcePolicy.parseEventTime(presented.latestTime);
        // 用户 2026-10-01「改成「不晚于」，三端一起」: the headline may equal the completion. An absent
        // completion time still never qualifies, as before (Pipi's status evidence requires one).
        if (owner.statusEventTime <= 0L || owner.statusEventTime < headlineAt) return null;
        ManualTimelineAuthorityPolicy.Candidate detail =
                repo.selectDetailTimeline(owner, candidates.get(), detailQuery.get(), 1L);
        ExpressTimeline.Track latest = detail == null ? null : latestTimedTrack(detail.result);
        return latest != null && ExpressSourcePolicy.parseEventTime(latest.time) > headlineAt
                ? latest : null;
    }

    /** Account queries join status arbitration without becoming Home timeline candidates. */
    ManualTimelineAuthorityPolicy.Candidate selectStatusAuthority(
            ExpressItem owner,
            List<ManualTimelineAuthorityPolicy.Candidate> manual,
            ExpressQueryResult query,
            ManualTimelineAuthorityPolicy.Candidate statusPresentation) {
        return selectStatusAuthority(repo.database(), owner, manual, query, statusPresentation, null);
    }

    private ManualTimelineAuthorityPolicy.Candidate selectStatusAuthority(
            SQLiteDatabase db,
            ExpressItem owner,
            List<ManualTimelineAuthorityPolicy.Candidate> manual,
            ExpressQueryResult query,
            ManualTimelineAuthorityPolicy.Candidate statusPresentation,
            VisibleProjectionSidecars sidecars) {
        query = query == null ? null : ownedAccountQuery(db, owner, query.waybill, sidecars);
        ArrayList<ManualTimelineAuthorityPolicy.Candidate> candidates = new ArrayList<>();
        if (manual != null) candidates.addAll(manual);
        if (owner != null && !owner.manuallyAdded
                && "interface5".equals(ExpressSourcePolicy.bindingSourceForOwner(
                        owner.stateOwner.isEmpty() ? owner.source : owner.stateOwner))
                && query != null && ExpressSourcePolicy.normalizeWaybill(owner.waybill).equals(
                        ExpressSourcePolicy.normalizeWaybill(query.waybill))) {
            query = ExpressRepositoryProviders.cleanJdTimeline(query, owner);
            candidates.add(new ManualTimelineAuthorityPolicy.Candidate(
                    TimelineSlot.V5_QUERY, query, 1L, false));
        }
        ManualTimelineAuthorityPolicy.Candidate dispatch = stationOverride(owner, statusPresentation, candidates);
        if (dispatch != null) return dispatch;
        boolean preserveSigned = owner != null && owner.signedRetainedAt > 0L;
        if (!preserveSigned && hasOwnedManualStatusPresentation(owner, statusPresentation)) {
            candidates.removeIf(candidate -> candidate == null || candidate.result == null
                    || candidate.result.semantic != statusPresentation.result.semantic);
        }
        return ManualTimelineAuthorityPolicy.selectStructuredStatus(candidates, preserveSigned);
    }

    static ManualTimelineAuthorityPolicy.Candidate stationOverride(ExpressItem owner,
            ManualTimelineAuthorityPolicy.Candidate selected,
            List<ManualTimelineAuthorityPolicy.Candidate> candidates) {
        if (owner == null) return null;
        ExpressQueryResult status = owner.manuallyAdded || owner.isShunFengSource()
                ? selected == null ? null : selected.result : ExpressRepositoryMerge.sourcePackage(owner);
        return ManualTimelineAuthorityPolicy.stationDonor(status, candidates);
    }

    /** Newer account evidence advances Home without rewriting the independent feed slot. */
    static ExpressItem restoreAccountActivity(
            ExpressItem owner, ExpressQueryResult query, boolean sameAccount) {
        return restoreAccountActivity(ExpressRepositoryList.feedProjection(owner), query, query, sameAccount).item;
    }

    private static TimelineProjection restoreAccountActivity(
            TimelineProjection projection, ExpressQueryResult query,
            ExpressQueryResult headlinePacket, boolean sameAccount) {
        ExpressItem owner = projection.item;
        if (owner == null || owner.manuallyAdded || owner.isShunFengSource()
                || !"interface5".equals(ExpressSourcePolicy.bindingSourceForOwner(
                        owner.stateOwner.isEmpty() ? owner.source : owner.stateOwner))
                || query == null || !ExpressSourcePolicy.normalizeWaybill(owner.waybill).equals(
                        ExpressSourcePolicy.normalizeWaybill(query.waybill))) return projection;
        query = ExpressRepositoryProviders.cleanJdTimeline(query, owner);
        ExpressTimeline.Track latest = latestTimedTrack(query);
        boolean takeActivity = latest != null && (owner.latestDetail.isEmpty()
                || ExpressStatusNormalizer.isHeadlinePlaceholder(owner.latestDetail, owner.semantic)
                || sameAccount && ExpressSourcePolicy.parseEventTime(latest.time)
                > ExpressSourcePolicy.parseEventTime(owner.latestTime));
        WorkerStatusProjection ownerStatus = WorkerStatusProjection.cached(owner.tracksJson);
        int ownerPriority = ownerStatus != null && ownerStatus.matches(owner.semantic, owner.statusEventTime)
                ? ownerStatus.priority : 0;
        // A newer query does not establish a carrier waybill; retain the owning order phase.
        StatusSemantic querySemantic = ExpressSourcePolicy.accountOrderPresentationSemantic(
                owner.stateOwner.isEmpty() ? owner.source : owner.stateOwner,
                owner.projectedWaybill, query.semantic, query.workerStatus != null);
        boolean orderPhase = querySemantic != query.semantic;
        int queryPriority = orderPhase ? 0 : WorkerStatusProjection.priority(query);
        boolean sameSemantic = querySemantic == owner.semantic;
        boolean takeStatus = sameAccount && ManualTimelineAuthorityPolicy.hasStructuredStatus(query)
                && (!sameSemantic || queryPriority >= ownerPriority)
                && (query.statusEventTime > owner.statusEventTime || sameSemantic && queryPriority > ownerPriority)
                && !(owner.semantic.terminal() && !querySemantic.terminal());
        if (!takeActivity && !takeStatus) return projection;
        ExpressItem presented = new ExpressItem(
                owner.rowId, owner.phone, owner.waybill, owner.courierCode, owner.companyName,
                takeStatus ? querySemantic : owner.semantic,
                takeStatus ? orderPhase ? querySemantic.label : query.statusDescription : owner.statusDescription,
                takeActivity ? latest.detail : owner.latestDetail,
                takeActivity ? latest.time : owner.latestTime,
                WorkerStatusProjection.attach(owner.tracksJson, takeStatus ? orderPhase ? null : query.workerStatus
                        : WorkerStatusProjection.cached(owner.tracksJson)),
                owner.remark, owner.source, owner.detailUrl,
                takeStatus ? query.statusEventTime : owner.statusEventTime, owner.updatedAt,
                owner.stateOwner, owner.routeOwner, owner.routeInterface,
                owner.routeCredential, owner.routeCredentialAvailable,
                owner.projectedWaybill, owner.projectedCompanyName, owner.projectedTracksJson,
                owner.sourceProvider, owner.manuallyAdded,
                owner.manualTimelineProvider, owner.manualTimelineSuccessAt, owner.sourceSemantic,
                owner.carrierNormalization, owner.signedRetainedAt)
                .withStatusStructured(takeStatus || owner.statusStructured);
        // Retained account presentation has no node enums; read them only from its own account packet.
        return new TimelineProjection(presented, takeActivity
                ? ExpressRepositoryList.headlineNode(presented, ExpressRepositoryProviders.cleanJdTimeline(headlinePacket, owner), false) : projection.headline);
    }

    /**
     * Ownership decision A (user, 2026-09-26): a projected order that holds its waybill first lists
     * the newer structured status of the waybill's own carrier record attached to it, with that
     * record's headline and headline time, by the rule {@link #restoreAccountActivity} applies to a
     * newer same-parcel v5_query. Presentation only: each record keeps its own row, observation
     * slot and timeline (the order's timeline gets the adopted status projection, never the carrier
     * record's nodes), and an attached order never lends its status to a waybill row (the
     * 2026-09-08 order-completion rule stands). Works on raw and projected reads alike, so the
     * notification comparison and the list see the same adoption.
     */
    private static TimelineProjection adoptAttachedCarrierStatus(SQLiteDatabase db, TimelineProjection projection) {
        return adoptAttachedCarrierStatus(db, projection, null);
    }

    private static TimelineProjection adoptAttachedCarrierStatus(
            SQLiteDatabase db, TimelineProjection projection, VisibleProjectionSidecars sidecars) {
        ExpressItem owner = projection.item;
        ExpressQueryResult carrier = attachedCarrierStatus(db, owner, sidecars);
        if (carrier == null) return projection;
        WorkerStatusProjection ownerStatus = WorkerStatusProjection.cached(owner.tracksJson);
        int ownerPriority = ownerStatus != null
                && ownerStatus.matches(owner.semantic, owner.statusEventTime)
                ? ownerStatus.priority : 0;
        int carrierPriority = WorkerStatusProjection.priority(carrier);
        boolean sameSemantic = carrier.semantic == owner.semantic;
        boolean takeStatus = (!sameSemantic || carrierPriority >= ownerPriority)
                && (carrier.statusEventTime > owner.statusEventTime
                || sameSemantic && carrierPriority > ownerPriority)
                && !(owner.semantic.terminal() && !carrier.semantic.terminal());
        if (!takeStatus) return projection;
        // 用户 2026-09-27：挂着的承运商记录里留下的评价，按这一订单行自己存下的签收证据该删的，不当表头。
        ExpressQueryResult shown = ExpressRepositoryProviders.cleanJdTimeline(carrier, owner, 0L);
        ExpressTimeline.Track latest = latestTimedTrack(shown);
        String detail = latest == null ? shown.latestDetail : latest.detail;
        String time = latest == null ? shown.latestTime : latest.time;
        // The headline follows the newest node (D6): an older carrier headline never replaces a
        // newer one, while the status is still adopted (user 2026-09-26, 跨端对齐裁决 #9; iOS
        // withAttachedCarrierStatus takesHeadline). An unreadable time counts as the oldest.
        boolean headline = !ExpressRepository.clean(detail).isEmpty()
                && Math.max(0L, ExpressSourcePolicy.parseEventTime(time))
                >= Math.max(0L, ExpressSourcePolicy.parseEventTime(owner.latestTime));
        ExpressItem presented = new ExpressItem(
                owner.rowId, owner.phone, owner.waybill, owner.courierCode, owner.companyName,
                carrier.semantic, carrier.statusDescription,
                headline ? detail : owner.latestDetail, headline ? time : owner.latestTime,
                WorkerStatusProjection.attach(owner.tracksJson, carrier.workerStatus),
                owner.remark, owner.source, owner.detailUrl,
                carrier.statusEventTime, owner.updatedAt,
                owner.stateOwner, owner.routeOwner, owner.routeInterface,
                owner.routeCredential, owner.routeCredentialAvailable,
                owner.projectedWaybill, owner.projectedCompanyName, owner.projectedTracksJson,
                owner.sourceProvider, owner.manuallyAdded,
                owner.manualTimelineProvider, owner.manualTimelineSuccessAt, owner.sourceSemantic,
                owner.carrierNormalization, owner.signedRetainedAt)
                .withStatusStructured(true);
        return new TimelineProjection(presented, headline
                ? ExpressRepositoryList.headlineNode(presented, shown, false) : projection.headline);
    }

    /**
     * The structured package of the carrier record attached to the waybill this projected order
     * holds, from the same account; null for any other row, including a waybill row with an order
     * attached to it.
     */
    static ExpressQueryResult attachedCarrierStatus(
            SQLiteDatabase db, ExpressItem owner, VisibleProjectionSidecars sidecars) {
        if (db == null || owner == null || owner.rowId <= 0L || !ExpressRepositoryOwnership.isOrderRow(owner)) return null;
        String record = ExpressSourcePolicy.normalizeWaybill(owner.waybill);
        String ownerSource = owner.stateOwner.isEmpty() ? owner.source : owner.stateOwner;
        String waybill = sidecars != null && sidecars.fullTablePreloaded
                ? sidecars.automaticIdentity(owner.waybill, ownerSource)
                : ExpressRepositoryOwnership.automaticIdentity(db, owner.waybill, ownerSource);
        if (record.isEmpty() || waybill.isEmpty() || waybill.equals(record)) return null;
        AutomaticOwnershipState ownership = sidecars != null && sidecars.fullTablePreloaded
                ? sidecars.ownershipByWaybill.get(waybill)
                : ExpressRepositoryOwnership.automaticOwnershipState(db, waybill);
        if (ownership == null || ownership.ownerRowId != owner.rowId
                || ownership.ownerProvider.isEmpty()
                || !record.equals(ExpressRepositoryOwnership.ownerRecordKey(db, ownership, sidecars))) return null;
        if (sidecars != null && sidecars.fullTablePreloaded) {
            return sidecars.qualifiedCarrierStatus(
                    db, waybill, ownership.ownerProvider, ownership.ownerBindingGeneration);
        }
        try (Cursor cursor = db.query(ExpressDatabase.AUTOMATIC_OBSERVATION_TABLE, null,
                "normalized_waybill=? AND record_key=? AND owner_provider=?"
                        + " AND binding_generation=? AND qualified=1",
                new String[]{waybill, waybill, ownership.ownerProvider,
                        ownership.ownerBindingGeneration},
                null, null, "observed_at DESC", "1")) {
            if (!cursor.moveToFirst()) return null;
            AutomaticObservation observation = ExpressRepositoryProviders.automaticObservation(cursor, false);
            if (ExpressSourcePolicy.isAccountOrderOwner(observation.packageOwner)) return null;
            return ManualTimelineAuthorityPolicy.hasStructuredStatus(observation.result)
                    ? observation.result : null;
        }
    }

    /**
     * Decision A: the projected order row holding this waybill, as the list shows it now, when the
     * incoming record is that waybill's own carrier record; null otherwise.
     */
    ExpressItem lendingOrderRow(SQLiteDatabase db, String normalized,
            String packageOwner, String recordWaybill) {
        if (ExpressSourcePolicy.isAccountOrderOwner(packageOwner) || normalized.isEmpty()
                || !normalized.equals(ExpressSourcePolicy.normalizeWaybill(recordWaybill))) {
            return null;
        }
        AutomaticOwnershipState ownership = ExpressRepositoryOwnership.automaticOwnershipState(db, normalized);
        if (ownership == null || ownership.ownerRowId <= 0L) return null;
        ExpressItem owner = repo.findManualOwner(db, ownership.ownerRowId);
        return owner == null || !ExpressRepositoryOwnership.isOrderRow(owner) ? null : projectTimelineAuthorities(owner);
    }

    static boolean samePresentation(ExpressItem left, ExpressItem right) {
        return left != null && right != null && samePresentedStatus(left, right)
                && samePresentedHeadline(left, right);
    }

    static boolean samePresentedStatus(ExpressItem left, ExpressItem right) {
        return left.semantic == right.semantic && left.statusEventTime == right.statusEventTime
                && left.statusDescription.equals(right.statusDescription);
    }

    static boolean samePresentedHeadline(ExpressItem left, ExpressItem right) {
        return left.latestDetail.equals(right.latestDetail) && left.latestTime.equals(right.latestTime);
    }

    TimelineProjection projectFrozenTimelineAuthorities(
            SQLiteDatabase db, ExpressItem owner, VisibleProjectionSidecars sidecars) {
        if (owner == null) return ExpressRepositoryList.feedProjection(null);
        if (owner.semantic == StatusSemantic.COMPLETED
                || owner.sourceSemantic == StatusSemantic.COMPLETED) {
            // 签收后冻结的行只可能换表头：轨迹和状态保持冻结时的样子（问题 3，见下）。
            ExpressTimeline.Track detail = jingDongDetailHeadlineAheadOfFeed(owner, owner,
                    () -> repo.eligibleManualCandidates(owner,
                            sidecars.manualTimelines.get(manualTimelineKey(owner))),
                    () -> detailQuery(db, owner, sidecars.interface5Timelines::get, sidecars));
            return ExpressRepositoryList.feedProjection(owner).withHeadline(detail);
        }
        ManualTimelineAuthorityPolicy.Candidate authority = completedCandidate(
                ManualTimelineAuthorityPolicy.selectForOwner(repo.eligibleManualCandidates(owner,
                        sidecars.manualTimelines.get(manualTimelineKey(owner))), owner.manuallyAdded));
        return projectManualTimelineProjection(owner, authority, null, authority);
    }

    private static ManualTimelineAuthorityPolicy.Candidate completedCandidate(
            ManualTimelineAuthorityPolicy.Candidate candidate) {
        return candidate != null && candidate.complete && candidate.result != null
                && candidate.result.semantic == StatusSemantic.COMPLETED ? candidate : null;
    }



    static String orderProjectionKey(String sourceId, String bindingSource) {
        return ExpressSourcePolicy.normalizeWaybill(sourceId) + '\u0000'
                + ExpressRepository.normalizeBindingSource(bindingSource);
    }

    static String manualTimelineKey(ExpressItem owner) {
        if (owner == null) return "";
        String stateOwner = owner.stateOwner.isEmpty() ? owner.source : owner.stateOwner;
        return owner.rowId + "\u0000"
                + ExpressSourcePolicy.normalizeWaybill(owner.displayWaybill()) + "\u0000"
                + ExpressSourcePolicy.bindingSourceForOwner(stateOwner);
    }

    static String manualTimelineKey(Cursor cursor) {
        return ExpressRepository.number(cursor, "owner_row_id") + "\u0000"
                + ExpressSourcePolicy.normalizeWaybill(
                ExpressRepository.text(cursor, "normalized_waybill")) + "\u0000"
                + ExpressRepository.normalizeBindingSource(ExpressRepository.text(cursor, "binding_source"));
    }



    static ExpressItem projectManualTimeline(
            ExpressItem owner, ManualTimelineAuthorityPolicy.Candidate authority) {
        return projectManualTimeline(owner, authority, null);
    }

    static ExpressItem projectManualTimeline(
            ExpressItem owner, ManualTimelineAuthorityPolicy.Candidate authority,
            ManualTimelineAuthorityPolicy.Candidate structuredTerminalAuthority) {
        return projectManualTimelineProjection(owner, authority, structuredTerminalAuthority, authority).item;
    }

    static TimelineProjection projectManualTimelineProjection(
            ExpressItem owner, ManualTimelineAuthorityPolicy.Candidate authority,
            ManualTimelineAuthorityPolicy.Candidate structuredTerminalAuthority,
            ManualTimelineAuthorityPolicy.Candidate statusPresentation) {
        authority = ExpressRepository.sanitizeManualTimelineCandidate(authority);
        statusPresentation = ExpressRepository.sanitizeManualTimelineCandidate(statusPresentation);
        structuredTerminalAuthority = ExpressRepository.sanitizeManualTimelineCandidate(
                structuredTerminalAuthority);
        ManualTimelineAuthorityPolicy.Candidate statusAuthority = statusPresentationAuthority(
                owner, structuredTerminalAuthority, statusPresentation);
        boolean dispatch = isStationOverride(owner, statusPresentation, statusAuthority);
        if (dispatch) {
            owner = withBorrowedStatus(owner, statusAuthority.result).withSignedRetainedAt(0L);
        } else if (owner != null && owner.semantic == StatusSemantic.UNKNOWN
                && hasStructuredStatus(statusAuthority)) {
            owner = withBorrowedStatus(owner, statusAuthority.result);
        }
        String currentOwner = owner == null ? ""
                : owner.stateOwner.isEmpty() ? owner.source : owner.stateOwner;
        if (owner == null || authority == null
                || !ManualTimelineAuthorityPolicy.isAuthoritative(authority)
                || !(owner.manuallyAdded || ExpressRepository.isAutomaticAccountOwner(currentOwner))) return ExpressRepositoryList.feedProjection(owner);
        boolean missingV5Timeline = ExpressRepository.isAutomaticAccountOwner(currentOwner)
                && !Kuaidi100TimelinePolicy.hasTimedTracking(ExpressRepositoryMerge.sourcePackage(owner));
        if (owner.isCainiaoSource() && !missingV5Timeline) return ExpressRepositoryList.feedProjection(owner);
        // V5 may fill an empty timeline from persisted detail; other interfaces keep their gate.
        if (!owner.manuallyAdded && owner.isJingDongSource() && !missingV5Timeline
                && (Kuaidi100TimelinePolicy.hasTimedTracking(ExpressRepositoryMerge.sourcePackage(owner))
                || !TimelineSlot.KDNIAO.equals(TimelineSlot.normalize(authority.provider)))) {
            return ExpressRepositoryList.feedProjection(owner);
        }
        // Only SF replaces an existing timed feed with the selected manual package.
        if (!owner.manuallyAdded && !owner.isShunFengSource()
                && Kuaidi100TimelinePolicy.hasTimedTracking(ExpressRepositoryMerge.sourcePackage(owner))) {
            return ExpressRepositoryList.feedProjection(owner);
        }
        ExpressTimeline.Track latest = latestTimedTrack(authority.result);
        if (latest == null) return ExpressRepositoryList.feedProjection(owner);
        boolean retainedSfStatus = owner.isShunFengSource() && hasStructuredStatus(statusAuthority)
                && rejectsSfStatus(owner, statusAuthority.result);
        if (retainedSfStatus) statusAuthority = null;
        StatusSemantic manualSemantic = hasStructuredStatus(statusAuthority)
                ? statusAuthority.result.semantic : StatusSemantic.UNKNOWN;
        boolean takeStructuredStatus = manualSemantic != StatusSemantic.UNKNOWN
                && (owner.manuallyAdded || owner.isShunFengSource() || owner.semantic == StatusSemantic.UNKNOWN)
                && !(owner.semantic.terminal() && !manualSemantic.terminal());
        StatusSemantic semantic = takeStructuredStatus ? manualSemantic : owner.semantic;
        long statusEventTime = takeStructuredStatus
                ? manualStatusEventTime(statusAuthority.result) : owner.statusEventTime;
        // 用户 2026-09-24 采纳（第 2 条 2a）：读时套合并时同一条表头规则，存下的旧表头不用等下次抓取。
        ExpressQueryResult headline = Kuaidi100TimelinePolicy.storedManualHeadline(authority.result);
        String latestTime = ExpressRepository.clean(headline.latestTime);
        String latestDetail = ExpressRepository.clean(headline.latestDetail);
        if (ExpressSourcePolicy.parseEventTime(latestTime) <= 0L || latestDetail.isEmpty()) {
            latestTime = latest.time;
            latestDetail = latest.detail;
        }
        ExpressQueryResult headlinePacket = authority.result;
        if (ExpressRepositoryDetailRefresh.isInterface5Automatic(owner) && !owner.isShunFengSource()
                && !owner.latestDetail.isEmpty()
                && !ExpressStatusNormalizer.isProviderErrorDetail(owner.latestDetail)) {
            latestTime = owner.latestTime;
            latestDetail = owner.latestDetail;
            headlinePacket = ExpressRepositoryMerge.sourcePackage(owner);
        }
        ManualTimelineAuthorityPolicy.Candidate descriptionAuthority =
                dispatch ? statusAuthority : statusPresentation == null ? authority : statusPresentation;
        boolean unstructuredH5 = !hasStructuredStatus(descriptionAuthority)
                && (TimelineSlot.K100_H5.equals(TimelineSlot.normalize(descriptionAuthority.provider))
                || TimelineSlot.isAutomaticH5(descriptionAuthority.provider));
        String statusDescription = retainedSfStatus || descriptionAuthority.providerErrorMetadataInvalidated || unstructuredH5
                || ExpressRepositoryDetailRefresh.isInterface5Automatic(owner) && !owner.isShunFengSource()
                ? owner.statusDescription : descriptionAuthority.result.statusDescription;
        ExpressItem presented = new ExpressItem(
                owner.rowId, owner.phone, owner.waybill, owner.courierCode, owner.companyName,
                semantic, statusDescription, latestDetail, latestTime,
                WorkerStatusProjection.attach(authority.result.tracksJson, takeStructuredStatus
                        ? statusAuthority.result.workerStatus : WorkerStatusProjection.cached(owner.tracksJson)),
                owner.remark, owner.source, owner.detailUrl,
                statusEventTime, owner.updatedAt,
                owner.stateOwner, owner.routeOwner, owner.routeInterface,
                owner.routeCredential, owner.routeCredentialAvailable,
                owner.projectedWaybill, owner.projectedCompanyName, owner.projectedTracksJson,
                owner.sourceProvider, owner.manuallyAdded,
                authority.provider, authority.successAt, owner.sourceSemantic,
                owner.carrierNormalization, owner.signedRetainedAt)
                .withStatusStructured(takeStructuredStatus || owner.statusStructured);
        return new TimelineProjection(presented, ExpressRepositoryList.headlineNode(presented, headlinePacket, false));
    }

    static long sfHistoryReference(ExpressQueryResult result) {
        long now = System.currentTimeMillis();
        long statusAt = result.statusEventTime;
        return Math.max(statusAt > 0L && statusAt <= now ? statusAt : 0L, sfLatestReferenceTrackAt(result, now));
    }

    private static long sfLatestReferenceTrackAt(ExpressQueryResult result, long now) {
        long reference = 0L;
        for (ExpressTimeline.Track track : ExpressTimeline.parse(result.tracksJson, "", "")) {
            if (!ExpressStatusNormalizer.isProviderErrorDetail(track.detail)
                    && track.epochMillis > reference && track.epochMillis <= now) reference = track.epochMillis;
        }
        return reference;
    }

    private static boolean rejectsSfStatus(ExpressItem accepted, ExpressQueryResult incoming) {
        if (accepted == null || incoming == null) return false;
        long now = System.currentTimeMillis();
        boolean undatedSigning = accepted.statusEventTime == 0L && incoming.statusEventTime == 0L
                && accepted.semantic == StatusSemantic.TRANSIT && incoming.semantic == StatusSemantic.COMPLETED;
        return accepted.isShunFengSource()
                && accepted.semantic != StatusSemantic.UNKNOWN && accepted.statusEventTime >= 0L
                && accepted.statusEventTime <= now
                && (incoming.statusEventTime > now || incoming.statusEventTime < accepted.statusEventTime
                || incoming.statusEventTime == accepted.statusEventTime && incoming.semantic != accepted.semantic && !undatedSigning);
    }

    static ExpressItem sfAcceptedOwner(ExpressItem owner,
            List<ManualTimelineAuthorityPolicy.Candidate> candidates, String preferred) {
        if (!owner.isShunFengSource()) return owner;
        for (ManualTimelineAuthorityPolicy.Candidate candidate : candidates) {
            if (candidate.provider.equals(preferred) && hasStructuredStatus(candidate)
                    && !rejectsSfStatus(owner, candidate.result)
                    && !(owner.semantic.terminal() && !candidate.result.semantic.terminal())) {
                return withBorrowedStatus(owner, candidate.result);
            }
        }
        return owner;
    }

    /** Presentation only: accepted status never becomes another provider's cache. */
    static ManualTimelineAuthorityPolicy.Candidate sfPresentation(ExpressItem accepted,
            ManualTimelineAuthorityPolicy.Candidate history,
            List<ManualTimelineAuthorityPolicy.Candidate> candidates) {
        ExpressQueryResult result = ManualTimelineAuthorityPolicy.presentationResult(history.result, candidates);
        if (rejectsSfStatus(accepted, result)
                || accepted.semantic.terminal() && !result.semantic.terminal()) {
            ExpressQueryResult status = new ExpressQueryResult(accepted.waybill, accepted.courierCode,
                    accepted.companyName, accepted.semantic, accepted.statusEventTime,
                    accepted.latestTime, accepted.latestDetail, accepted.tracksJson, "", accepted.phone,
                    "", "", "", "").withManualStatusEvidence(accepted.statusDescription, true);
            result = ManualTimelineAuthorityPolicy.automaticPresentationResult(result, status, candidates);
        }
        String statusProvider = history.provider;
        if (result != history.result) {
            statusProvider = ManualTimelineAuthorityPolicy.PREFERRED_FEED;
            for (ManualTimelineAuthorityPolicy.Candidate donor : candidates) {
                if (hasStructuredStatus(donor) && donor.result.semantic == result.semantic
                        && donor.result.statusEventTime == result.statusEventTime) {
                    statusProvider = donor.provider;
                    break;
                }
            }
        }
        return new ManualTimelineAuthorityPolicy.Candidate(statusProvider, result, history.successAt,
                history.complete, history.providerErrorMetadataInvalidated);
    }

    static boolean sfLatestNodeConflict(ExpressQueryResult history,
            List<ManualTimelineAuthorityPolicy.Candidate> candidates) {
        long latest = Kuaidi100TimelinePolicy.latestTimedEventMillis(history);
        long now = System.currentTimeMillis();
        List<StatusSemantic> known = ExpressTimeline.latestTrackStatuses(history.tracksJson, history.timelineProvider);
        for (ManualTimelineAuthorityPolicy.Candidate candidate : candidates) {
            long reference = sfLatestReferenceTrackAt(candidate.result, now);
            if (reference < latest || reference <= 0L) continue;
            for (StatusSemantic status : ExpressTimeline.latestTrackStatuses(
                    candidate.result.tracksJson, candidate.provider, now)) {
                if (status != StatusSemantic.UNKNOWN && known.stream().anyMatch(
                        value -> value != StatusSemantic.UNKNOWN && value != status)) return true;
            }
        }
        return false;
    }

    static boolean isStationOverride(ExpressItem owner, ManualTimelineAuthorityPolicy.Candidate selected,
            ManualTimelineAuthorityPolicy.Candidate candidate) {
        return candidate != null && candidate.result != null && ManualTimelineAuthorityPolicy.isStation(candidate.result.workerStatus)
                && stationOverride(owner, selected, java.util.Collections.singletonList(candidate)) != null;
    }

    static ManualTimelineAuthorityPolicy.Candidate statusPresentationAuthority(ExpressItem owner,
            ManualTimelineAuthorityPolicy.Candidate structuredTerminalAuthority,
            ManualTimelineAuthorityPolicy.Candidate statusPresentation) {
        if (isStationOverride(owner, statusPresentation, structuredTerminalAuthority)) return structuredTerminalAuthority;
        ManualTimelineAuthorityPolicy.Candidate statusAuthority =
                owner != null && owner.semantic == StatusSemantic.UNKNOWN
                        && !hasOwnedManualStatusPresentation(owner, statusPresentation)
                        && hasStructuredStatus(structuredTerminalAuthority)
                        ? structuredTerminalAuthority
                        : hasStructuredStatus(statusPresentation) ? statusPresentation : structuredTerminalAuthority;
        if (hasStructuredStatus(statusAuthority) && hasStructuredStatus(structuredTerminalAuthority)
                && statusAuthority.result.semantic == structuredTerminalAuthority.result.semantic
                && WorkerStatusProjection.priority(structuredTerminalAuthority.result)
                        > WorkerStatusProjection.priority(statusAuthority.result)) {
            statusAuthority = structuredTerminalAuthority;
        }
        if (owner != null && owner.signedRetainedAt > 0L
                && hasStructuredStatus(structuredTerminalAuthority)
                && structuredTerminalAuthority.result.semantic == StatusSemantic.COMPLETED) {
            statusAuthority = structuredTerminalAuthority;
        }
        return statusAuthority;
    }

    private static boolean hasOwnedManualStatusPresentation(ExpressItem owner,
            ManualTimelineAuthorityPolicy.Candidate presentation) {
        return owner != null && (owner.manuallyAdded || owner.isShunFengSource())
                && hasStructuredStatus(presentation);
    }

    static long manualStatusEventTime(ExpressQueryResult result) {
        return result == null ? 0L : Math.max(0L, result.statusEventTime);
    }

    static boolean hasStructuredStatus(ManualTimelineAuthorityPolicy.Candidate candidate) {
        return ManualTimelineAuthorityPolicy.hasStructuredStatus(candidate);
    }

    private static ExpressItem withBorrowedStatus(ExpressItem owner, ExpressQueryResult donor) {
        return new ExpressItem(
                owner.rowId, owner.phone, owner.waybill, owner.courierCode, owner.companyName,
                donor.semantic, donor.statusDescription, owner.latestDetail, owner.latestTime,
                WorkerStatusProjection.attach(owner.tracksJson, donor.workerStatus),
                owner.remark, owner.source, owner.detailUrl,
                manualStatusEventTime(donor), owner.updatedAt,
                owner.stateOwner, owner.routeOwner, owner.routeInterface,
                owner.routeCredential, owner.routeCredentialAvailable,
                owner.projectedWaybill, owner.projectedCompanyName, owner.projectedTracksJson,
                owner.sourceProvider, owner.manuallyAdded, owner.manualTimelineProvider,
                owner.manualTimelineSuccessAt, owner.sourceSemantic,
                owner.carrierNormalization, owner.signedRetainedAt)
                .withStatusStructured(true);
    }

    static ExpressTimeline.Track latestTimedTrack(ExpressQueryResult result) {
        return Kuaidi100TimelinePolicy.latestTimedTrack(result);
    }

    static boolean sameOwnerIdentity(ExpressItem current, ExpressItem expected) {
        if (current == null || expected == null || current.rowId != expected.rowId) return false;
        String currentOwner = current.stateOwner.isEmpty() ? current.source : current.stateOwner;
        String expectedOwner = expected.stateOwner.isEmpty()
                ? expected.source : expected.stateOwner;
        return ExpressSourcePolicy.normalizeWaybill(current.waybill).equals(
                ExpressSourcePolicy.normalizeWaybill(expected.waybill))
                && ExpressSourcePolicy.source(currentOwner).equals(
                ExpressSourcePolicy.source(expectedOwner))
                && current.sourceProvider.equals(expected.sourceProvider)
                && current.courierCode.equalsIgnoreCase(expected.courierCode);
    }

    static boolean shouldPersistSourceProvider(
            String incomingOwner, boolean authorizedAccountWrite, String sourceProvider) {
        if (!authorizedAccountWrite || ExpressRepository.clean(sourceProvider).isEmpty()) return false;
        String owner = ExpressSourcePolicy.source(incomingOwner);
        return ExpressSourcePolicy.SOURCE_INTERFACE5.equals(owner)
                || ExpressSourcePolicy.SOURCE_INTERFACE5_JD.equals(owner)
                || ExpressSourcePolicy.SOURCE_INTERFACE6.equals(owner)
                || ExpressSourcePolicy.SOURCE_LEGACY_ACCOUNT_ORDER.equals(owner);
    }
}

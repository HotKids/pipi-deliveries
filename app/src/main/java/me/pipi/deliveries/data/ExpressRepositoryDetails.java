package me.pipi.deliveries.data;

import android.content.ContentValues;
import android.content.Context;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import me.pipi.deliveries.data.ExpressRepository.DetailPresentation;
import me.pipi.deliveries.data.ExpressRepository.ManualQueryOwnerChangedException;
import me.pipi.deliveries.data.ExpressRepository.ManualQueryOwnerClaim;
import me.pipi.deliveries.data.ExpressRepository.ManualTimelineRetryState;
import me.pipi.deliveries.data.ExpressRepository.OwnerAttribution;
import me.pipi.deliveries.model.ExpressItem;
import me.pipi.deliveries.model.ExpressQueryResult;
import me.pipi.deliveries.model.ExpressStatusNormalizer;
import me.pipi.deliveries.model.ExpressTimeline;
import me.pipi.deliveries.model.StatusSemantic;
import me.pipi.deliveries.model.WorkerStatusProjection;
import me.pipi.deliveries.network.ExpressLog;
import static me.pipi.deliveries.data.ExpressRepository.DETAIL_SELECTION_PREFS;
import static me.pipi.deliveries.data.ExpressRepository.detailSelections;

final class ExpressRepositoryDetails {
    private final ExpressRepository repo;

    ExpressRepositoryDetails(ExpressRepository repo) {
        this.repo = repo;
    }

    static void loadDetailSelections(Context context) {
        if (detailSelections != null || context == null) return;
        Map<String, String> loaded = new ConcurrentHashMap<>();
        try {
            android.content.SharedPreferences preferences = context.getSharedPreferences(
                    DETAIL_SELECTION_PREFS, 0);
            android.content.SharedPreferences.Editor migration = null;
            for (Map.Entry<String, ?> entry : preferences.getAll().entrySet()) {
                if (entry.getValue() instanceof String) {
                    String original = (String) entry.getValue();
                    String canonical = TimelineSlot.normalize(original);
                    if (canonical.isEmpty()) {
                        if (migration == null) migration = preferences.edit();
                        migration.remove(entry.getKey());
                        continue;
                    }
                    loaded.put(entry.getKey(), canonical);
                    if (!original.equals(canonical)) {
                        if (migration == null) migration = preferences.edit();
                        migration.putString(entry.getKey(), canonical);
                    }
                }
            }
            if (migration != null) migration.apply();
        } catch (RuntimeException ignored) {
            // A corrupt preference file only loses the sticky choice, never the caches.
        }
        detailSelections = loaded;
    }

    static String detailSelectionKey(ExpressItem item) {
        if (item == null) return "";
        return item.rowId + "\u0000"
                + ExpressSourcePolicy.normalizeWaybill(item.displayWaybill());
    }

    /** 上一轮详情页显示的包；没有记录时为空串（照常排序）。 */
    static String preferredDetailProvider(ExpressItem item) {
        Map<String, String> selections = detailSelections;
        if (selections == null || item == null) return "";
        String value = selections.get(detailSelectionKey(item));
        return value == null ? "" : value;
    }

    /**
     * 记住详情页这次显示的是哪个包（用户定 2026-09-05 晚：下一轮点进来默认还显示它）。
     * provider 用统一槽名，行自己的 feed 包记作 {@link ManualTimelineAuthorityPolicy#PREFERRED_FEED}。
     */
    void rememberDetailSelection(ExpressItem item, String provider) {
        String key = detailSelectionKey(item);
        String value = provider == null ? "" : provider.trim();
        if (key.isEmpty() || value.isEmpty()) return;
        if (!ManualTimelineAuthorityPolicy.PREFERRED_FEED.equals(value)) {
            value = TimelineSlot.normalize(value);
            if (value.isEmpty()) return;
        }
        synchronized (ExpressRepository.class) {
            ExpressRepository.loadDetailSelections(repo.context);
            Map<String, String> selections = detailSelections;
            if (selections == null || value.equals(selections.get(key))) return;
            selections.put(key, value);
            repo.context.getSharedPreferences(DETAIL_SELECTION_PREFS, 0).edit()
                    .putString(key, value).apply();
        }
    }

    /** Rechecks the accepted pair after Online returns; no response is persisted by this gate. */
    boolean shunFengOnlineHistoryAligned(ExpressItem expected,
            ManualQueryOwnerClaim claim, ExpressQueryResult online) {
        ExpressItem current = expected == null ? null : repo.findManualOwner(expected.rowId);
        if (!ExpressRepository.sameOwnerIdentity(current, expected) || claim == null
                || !ExpressRepositoryOwnership.manualQueryOwnerClaimMatches(repo.database(), current, claim)) {
            throw new ManualQueryOwnerChangedException();
        }
        if (!current.isShunFengSource()) return true;
        List<ManualTimelineAuthorityPolicy.Candidate> stored = eligibleManualCandidates(current,
                manualTimelineCandidates(repo.database(), current));
        ExpressItem accepted = ExpressRepositoryAttribution.sfAcceptedOwner(current, stored, preferredDetailProvider(current));
        List<ManualTimelineAuthorityPolicy.Candidate> candidates = sfQueryCandidates(stored, online);
        long reference = accepted.statusEventTime > 0L
                && accepted.statusEventTime <= System.currentTimeMillis() ? accepted.statusEventTime : 0L;
        for (ManualTimelineAuthorityPolicy.Candidate candidate : candidates) {
            reference = Math.max(reference, ExpressRepositoryAttribution.sfHistoryReference(candidate.result));
        }
        for (ManualTimelineAuthorityPolicy.Candidate candidate : candidates) {
            if (TimelineSlot.V6_QUERY.equals(candidate.provider)) {
                return ManualTimelineAuthorityPolicy.timelineStartAligned(
                        ExpressRepositoryAttribution.sfPresentation(accepted, candidate, candidates).result, reference)
                        && !ExpressRepositoryAttribution.sfLatestNodeConflict(candidate.result, candidates);
            }
        }
        return false;
    }

    /** Existing SF rows preview the same independently ranked packets as their saved detail. */
    ExpressQueryResult manualQueryPreview(ExpressItem expected,
            ManualQueryOwnerClaim claim, ExpressQueryResult incoming) {
        if (expected == null || !expected.isShunFengSource()) return incoming;
        ExpressItem current = repo.findManualOwner(expected.rowId);
        if (!ExpressRepository.sameOwnerIdentity(current, expected) || claim == null
                || !ExpressRepositoryOwnership.manualQueryOwnerClaimMatches(repo.database(), current, claim)) return null;
        List<ManualTimelineAuthorityPolicy.Candidate> stored = eligibleManualCandidates(current,
                manualTimelineCandidates(repo.database(), current));
        ExpressItem accepted = ExpressRepositoryAttribution.sfAcceptedOwner(current, stored, preferredDetailProvider(current));
        List<ManualTimelineAuthorityPolicy.Candidate> candidates = sfQueryCandidates(stored, incoming);
        ManualTimelineAuthorityPolicy.Candidate selected = selectDetailTimelineDecision(
                accepted, candidates, null, 0L).candidate;
        return selected == null ? null : ExpressRepositoryAttribution.sfPresentation(accepted, selected, candidates).result;
    }

    private static List<ManualTimelineAuthorityPolicy.Candidate> sfQueryCandidates(
            List<ManualTimelineAuthorityPolicy.Candidate> stored, ExpressQueryResult incoming) {
        ArrayList<ManualTimelineAuthorityPolicy.Candidate> candidates = new ArrayList<>(stored);
        if (incoming == null) return candidates;
        ManualTimelineAuthorityPolicy.Candidate response = new ManualTimelineAuthorityPolicy.Candidate(
                incoming.timelineProvider, incoming, Math.max(1L, System.currentTimeMillis()), false);
        for (int i = 0; i < candidates.size(); i++) {
            ManualTimelineAuthorityPolicy.Candidate candidate = candidates.get(i);
            if (candidate.provider.equals(response.provider)) {
                candidates.set(i, ManualTimelineAuthorityPolicy.mergeSameProvider(candidate, response));
                return candidates;
            }
        }
        if (ManualTimelineAuthorityPolicy.isAuthoritative(response)) candidates.add(response);
        return candidates;
    }

    /** Returns one exact provider cache without exposing a mixed timeline package. */
    ManualTimelineAuthorityPolicy.Candidate manualTimelineCandidate(
            ExpressItem expectedOwner, String provider) {
        if (expectedOwner == null) return null;
        ExpressItem current = repo.findManualOwner(expectedOwner.rowId);
        if (!ExpressRepository.sameOwnerIdentity(current, expectedOwner)) return null;
        return manualTimelineCandidate(
                repo.database(), current, TimelineSlot.normalize(provider));
    }

    /**
     * SF Home shares the detail package; structured status retains its existing source authority.
     *
     * Only already-eligible same-parcel caches may advance SF's coarse feed reference.
     * Other sources retain their own feed reference; selection never starts a query.
     */
    ManualTimelineAuthorityPolicy.Candidate manualDetailTimelineAuthority(
            ExpressItem expectedOwner) {
        if (expectedOwner == null) return null;
        ExpressItem current = repo.findManualOwner(expectedOwner.rowId);
        if (!ExpressRepository.sameOwnerIdentity(current, expectedOwner)) return null;
        return storedDetailDecision(current, true).candidate;
    }

    /**
     * 用户采纳 2026-09-24：缓存的自动 H5 包要挡手动链，得详情选包自己也判它完整——同一次评判（揽收、最新节点
     * 不落后账号参照超过 {@link ManualTimelineAuthorityPolicy#DETAIL_COMPLETE_SKEW_MS}），不是另写一套。
     * 选包没排进去的包（串包、不合格）一律不算。
     */
    boolean detailRanksPackageComplete(ExpressItem expectedOwner, String provider) {
        if (expectedOwner == null) return false;
        ExpressItem current = repo.findManualOwner(expectedOwner.rowId);
        return ExpressRepository.sameOwnerIdentity(current, expectedOwner)
                && storedDetailDecision(current, false).rankedComplete(provider);
    }

    /**
     * The presentation a detail refresh compares before and after itself (user 2026-09-28: its end
     * event is committed only when what the page shows changed, as iOS compares the shipment's
     * effective fingerprint). Null when the row is gone or is no longer the same owner.
     */
    DetailPresentation detailPresentation(ExpressItem expectedOwner) {
        if (expectedOwner == null) return null;
        ExpressItem current = repo.findManualOwner(expectedOwner.rowId);
        if (!ExpressRepository.sameOwnerIdentity(current, expectedOwner)) return null;
        ManualTimelineAuthorityPolicy.DetailDecision decision = storedDetailDecision(current, false);
        ExpressQueryResult shown = decision.candidate == null ? ExpressRepositoryMerge.sourcePackage(current) : decision.candidate.result;
        String provider = decision.candidate != null ? TimelineSlot.normalize(decision.candidate.provider)
                : "interface5".equals(ExpressSourcePolicy.bindingSourceForOwner(
                        current.stateOwner.isEmpty() ? current.source : current.stateOwner))
                        ? "v5_list" : TimelineSlot.V6_LIST;
        int tracks = Kuaidi100TimelinePolicy.timedTrackCount(shown);
        String fingerprint = current.semantic + "|" + current.statusEventTime + "|" + current.latestTime
                + "|" + current.latestDetail + "|" + current.displayWaybill() + "|" + current.displayCourierCode()
                + "|" + provider + "|" + tracks + "|" + Kuaidi100TimelinePolicy.latestTimedEventMillis(shown)
                + "|" + (shown == null ? "" : shown.latestTime + "|" + shown.latestDetail);
        return new DetailPresentation(provider, tracks, ManualTimelineAuthorityPolicy.latestEventTime(shown),
                Kuaidi100TimelinePolicy.latestTimedEventMillis(shown), fingerprint);
    }

    /** The detail selection over what is stored now; the one path behind both questions above. */
    ManualTimelineAuthorityPolicy.DetailDecision storedDetailDecision(
            ExpressItem current, boolean logSelection) {
        return storedDetailDecision(repo.database(), current, logSelection);
    }

    ManualTimelineAuthorityPolicy.DetailDecision storedDetailDecision(
            SQLiteDatabase db, ExpressItem current, boolean logSelection) {
        ExpressQueryResult query = null;
        long querySuccessAt = 1L;
        if (ExpressRepositoryDetailRefresh.isInterface5Automatic(current)) {
            for (String identity : new String[]{current.displayWaybill(), current.waybill}) {
                try (Cursor cursor = db.query(ExpressDatabase.ACCOUNT_V5_TIMELINE_TABLE, null,
                        "normalized_waybill=?", new String[]{ExpressSourcePolicy.normalizeWaybill(identity)},
                        null, null, null, "1")) {
                    if (!cursor.moveToFirst()) continue;
                    OwnerAttribution stored = OwnerAttribution.fromQueryKey(ExpressRepository.text(cursor, "owner_attribution"));
                    if (stored == null || !stored.equals(ExpressRepositoryAttribution.queryOwnerAttribution(db, current))) continue;
                    ExpressQueryResult candidate = ExpressRepositoryProviders.cleanJdTimeline(ExpressRepositoryAttribution.accountQueryPacket(cursor), current);
                    if (!Kuaidi100TimelinePolicy.hasTimedTracking(candidate)) continue;
                    query = candidate;
                    querySuccessAt = Math.max(1L, ExpressRepository.number(cursor, "updated_at"));
                    break;
                }
            }
        }
        List<ManualTimelineAuthorityPolicy.Candidate> candidates = manualTimelineCandidates(db, current);
        ManualTimelineAuthorityPolicy.DetailDecision decision = selectDetailTimelineDecision(
                current, candidates, query, querySuccessAt);
        if (logSelection) logDetailSelection(current, candidates, query, decision);
        return decision;
    }

    private void logDetailSelection(ExpressItem owner,
            List<ManualTimelineAuthorityPolicy.Candidate> stored, ExpressQueryResult query,
            ManualTimelineAuthorityPolicy.DetailDecision decision) {
        if (!ExpressLog.hasScope()) {
            try (ExpressLog.Scope ignored = ExpressLog.scope(ExpressLog.newFlowId("detail"), "cache_read",
                    "interface5".equals(ExpressSourcePolicy.bindingSourceForOwner(owner.stateOwner)) ? "v5" : "v6")) {
                logDetailSelection(owner, stored, query, decision);
            }
            return;
        }
        ManualTimelineAuthorityPolicy.Candidate selected = decision.candidate;
        String selectionReason = decision.reason;
        String sourceProvider = ExpressLog.source(owner.sourceProvider, owner.manuallyAdded);
        String feedProvider = "interface5".equals(ExpressSourcePolicy.bindingSourceForOwner(
                owner.stateOwner.isEmpty() ? owner.source : owner.stateOwner)) ? "v5_list" : TimelineSlot.V6_LIST;
        ExpressQueryResult feed = ExpressRepositoryMerge.sourcePackage(owner);
        ArrayList<ManualTimelineAuthorityPolicy.Candidate> candidates = new ArrayList<>();
        candidates.add(new ManualTimelineAuthorityPolicy.Candidate(feedProvider, feed, 1L, false));
        if (stored != null) candidates.addAll(stored);
        if (query != null) candidates.add(new ManualTimelineAuthorityPolicy.Candidate(TimelineSlot.V5_QUERY, query, 1L, false));
        List<ManualTimelineAuthorityPolicy.Candidate> eligible = eligibleManualCandidates(owner, stored);
        boolean cainiaoActive = repo.cainiaoManualFallbackActivated(owner);
        boolean sfManual = owner.isShunFengSource() && eligible.stream().anyMatch(
                ManualTimelineAuthorityPolicy::isShunFengManualCandidate);
        int available = 0;
        long reference = Math.max(owner.statusEventTime, ExpressTimeline.parseTime(owner.latestTime));
        boolean accountPresentation = !owner.manuallyAdded && !owner.isShunFengSource();
        ExpressQueryResult accountStatus = accountPresentation ? accountStatusPresentation(owner, query) : null;
        if (accountPresentation) reference = accountHistoryReference(feed, candidates);
        ExpressItem sfOwner = sfManual ? ExpressRepositoryAttribution.sfAcceptedOwner(owner, eligible, preferredDetailProvider(owner)) : owner;
        if (sfManual) {
            reference = sfOwner.statusEventTime > 0L && sfOwner.statusEventTime <= System.currentTimeMillis()
                    ? sfOwner.statusEventTime : 0L;
            for (ManualTimelineAuthorityPolicy.Candidate candidate : eligible) {
                reference = Math.max(reference, ExpressRepositoryAttribution.sfHistoryReference(candidate.result));
            }
        }
        for (ManualTimelineAuthorityPolicy.Candidate candidate : candidates) {
            if (candidate == null || candidate.result == null) continue;
            ExpressQueryResult result = candidate.result;
            boolean sfCandidate = sfManual && ManualTimelineAuthorityPolicy.isShunFengManualCandidate(candidate);
            ExpressQueryResult quality = sfCandidate ? ExpressRepositoryAttribution.sfPresentation(sfOwner, candidate, eligible).result
                    : accountPresentation
                        ? ManualTimelineAuthorityPolicy.automaticPresentationResult(result, accountStatus, candidates)
                        : ManualTimelineAuthorityPolicy.presentationResult(result, candidates);
            boolean detailComplete = sfCandidate ? decision.rankedComplete(candidate.provider)
                    : ManualTimelineAuthorityPolicy.detailTimelineComplete(quality, reference);
            String incompleteReason = ManualTimelineAuthorityPolicy.detailTimelineIncompleteReason(quality, reference);
            if (sfCandidate && !detailComplete && incompleteReason == null) incompleteReason = "status_mismatch";
            boolean usable = Kuaidi100TimelinePolicy.hasTimedTracking(result);
            available++;
            String gateReason = !usable ? "no_tracks"
                    : candidate == candidates.get(0) ? sfManual ? "sf_manual_authority"
                        : Kuaidi100TimelinePolicy.timedTrackCount(feed) < ManualTimelineAuthorityPolicy.SOURCE_TIMELINE_MIN_TRACKS
                            && !ManualTimelineAuthorityPolicy.detailTimelineComplete(quality, reference)
                            && (eligible.stream().anyMatch(value -> Kuaidi100TimelinePolicy.timedTrackCount(value.result)
                                    >= ManualTimelineAuthorityPolicy.SOURCE_TIMELINE_MIN_TRACKS)
                                || Kuaidi100TimelinePolicy.timedTrackCount(query) >= ManualTimelineAuthorityPolicy.SOURCE_TIMELINE_MIN_TRACKS)
                            ? "source_summary_only" : null
                    : sfManual && !ManualTimelineAuthorityPolicy.isShunFengManualCandidate(candidate)
                        ? "sf_manual_authority" : manualCandidateRejectionReason(owner, candidate, cainiaoActive);
            ExpressLog.write("detail.timeline.candidate", "stage", "detail_refresh", "trigger", "cache_read",
                    "sourceProvider", sourceProvider, "waybillTail", ExpressLog.tail(owner.displayWaybill()),
                    "carrierCode", owner.displayCourierCode(), "automatic", !owner.manuallyAdded,
                    "timelineProvider", candidate.provider, "level", candidate.provider,
                    "captureComplete", candidate.complete, "structuredStatus", result.structuredStatusEvidence,
                    "statusSemantic", result.semantic, "statusEventAtMs", result.statusEventTime,
                    "latestTrackAtMs", Kuaidi100TimelinePolicy.latestTimedEventMillis(result),
                    "latestEventAtMs", ManualTimelineAuthorityPolicy.latestEventTime(result),
                    "effectiveTrackCount", Kuaidi100TimelinePolicy.timedTrackCount(result),
                    "detailComplete", detailComplete,
                    "incompleteReason", incompleteReason,
                    "hasPickup", Kuaidi100TimelinePolicy.hasPickupEvidence(result),
                    "candidateEligible", gateReason == null, "gateReason", gateReason,
                    "cainiaoFallbackActive", cainiaoActive,
                    "waybillMatches", ExpressSourcePolicy.normalizeWaybill(result.waybill).equals(
                            ExpressSourcePolicy.normalizeWaybill(owner.displayWaybill())),
                    "waybillMatchesOrder", owner.isAccountOrder() && ExpressSourcePolicy.normalizeWaybill(result.waybill).equals(
                            ExpressSourcePolicy.normalizeWaybill(owner.waybill)),
                    "earliestTrackAtMs", earliestTimedTrackAt(result),
                    "foreignAnchorAtMs", foreignPackageAnchorAt(owner),
                    "foreignPackage", isForeignManualPackage(owner, result),
                    "result", usable ? "available" : "empty");
        }
        ExpressQueryResult result = selected == null ? feed : selected.result;
        ExpressQueryResult presentedDetail = selected == null ? result
                : ManualTimelineAuthorityPolicy.withOwnerOrderStage(owner, feed, selected);
        String provider = selected == null ? feedProvider : selected.provider;
        ManualTimelineAuthorityPolicy.Candidate statusPresentation = ManualTimelineAuthorityPolicy.selectForOwner(
                eligible, owner.manuallyAdded, preferredDetailProvider(owner));
        if (owner.isShunFengSource() && selected != null) {
            owner = ExpressRepositoryAttribution.sfAcceptedOwner(owner, eligible, preferredDetailProvider(owner));
            statusPresentation = ExpressRepositoryAttribution.sfPresentation(owner, selected, eligible);
        }
        ManualTimelineAuthorityPolicy.Candidate status = ExpressRepositoryAttribution.statusPresentationAuthority(owner,
                repo.selectStatusAuthority(owner, eligible, query, statusPresentation), statusPresentation);
        boolean borrowed = ExpressRepositoryAttribution.isStationOverride(owner, statusPresentation, status)
                || ExpressRepositoryAttribution.hasStructuredStatus(status)
                && (owner.manuallyAdded || owner.isShunFengSource() || owner.semantic == StatusSemantic.UNKNOWN)
                && !(owner.semantic.terminal() && !status.result.semantic.terminal());
        if (!owner.manuallyAdded && !owner.isShunFengSource() && query != null
                && ManualTimelineAuthorityPolicy.hasStructuredStatus(query)
                && query.statusEventTime > owner.statusEventTime
                && !(owner.semantic.terminal() && !query.semantic.terminal())) {
            status = new ManualTimelineAuthorityPolicy.Candidate(TimelineSlot.V5_QUERY, query, 1L, false);
            borrowed = true;
        }
        StatusSemantic semantic = borrowed ? status.result.semantic : owner.semantic;
        long statusAt = borrowed ? status.result.statusEventTime : owner.statusEventTime;
        ExpressQueryResult presented = result == null ? null : new ExpressQueryResult(result.waybill,
                result.courierCode, result.companyName, semantic, statusAt, result.latestTime,
                result.latestDetail, WorkerStatusProjection.attach(result.tracksJson,
                        borrowed ? status.result.workerStatus : WorkerStatusProjection.cached(owner.tracksJson)),
                result.detailUrl, result.phone, result.timelineProvider,
                result.routeInterface, result.routeCredential, result.sourceProvider, result.carrierNormalization)
                .withManualStatusEvidence(borrowed ? status.result.statusDescription : owner.statusDescription,
                        borrowed || result.structuredStatusEvidence);
        reference = owner.manuallyAdded ? 0L : Math.max(statusAt,
                owner.isShunFengSource() ? ManualTimelineAuthorityPolicy.latestEventTime(result) : reference);
        String incomplete = owner.isShunFengSource() && !semantic.terminal() ? "sf_active"
                : ManualTimelineAuthorityPolicy.detailTimelineIncompleteReason(presented, reference);
        boolean complete = incomplete == null;
        ExpressItem displayed = repo.projectTimelineAuthorities(owner);
        String headlineProvider = displayed.latestDetail.equals(owner.latestDetail)
                && displayed.latestTime.equals(owner.latestTime) ? feedProvider
                : query != null && ExpressRepositoryAttribution.latestTimedTrack(query) != null
                    && displayed.latestDetail.equals(ExpressRepositoryAttribution.latestTimedTrack(query).detail)
                    && displayed.latestTime.equals(ExpressRepositoryAttribution.latestTimedTrack(query).time) ? TimelineSlot.V5_QUERY : provider;
        ExpressLog.write("detail.timeline.selected", "stage", "detail_refresh", "trigger", "cache_read",
                "sourceProvider", sourceProvider, "waybillTail", ExpressLog.tail(owner.displayWaybill()),
                "carrierCode", owner.displayCourierCode(), "automatic", !owner.manuallyAdded,
                "selected", result != null, "candidateCount", candidates.size(), "availableCandidateCount", available,
                "timelineProvider", provider, "detailTimelineProvider", provider, "historyProvider", provider,
                "headlineProvider", headlineProvider, "statusProvider", borrowed ? status.provider : feedProvider,
                "selectionReason", selectionReason,
                "effectiveTrackCount", Kuaidi100TimelinePolicy.timedTrackCount(result),
                "detailEffectiveTrackCount", Kuaidi100TimelinePolicy.timedTrackCount(presentedDetail),
                "feedEventAtMs", Math.max(feed.statusEventTime, Kuaidi100TimelinePolicy.latestTimedEventMillis(feed)),
                "latestTrackAtMs", Kuaidi100TimelinePolicy.latestTimedEventMillis(result),
                "latestEventAtMs", Math.max(Kuaidi100TimelinePolicy.latestTimedEventMillis(result), statusAt),
                "statusEventAtMs", statusAt, "statusSemantic", semantic,
                "signedRetainedAtMs", owner.signedRetainedAt,
                "structuredStatus", borrowed || result != null && result.structuredStatusEvidence,
                "orderStagePrepended", presentedDetail != result,
                "detailComplete", complete, "incompleteReason", incomplete,
                "result", complete ? "complete" : "partial");
    }

    ManualTimelineAuthorityPolicy.Candidate selectDetailTimeline(
            ExpressItem current, List<ManualTimelineAuthorityPolicy.Candidate> stored,
            ExpressQueryResult query, long querySuccessAt) {
        return selectDetailTimelineDecision(current, stored, query, querySuccessAt).candidate;
    }

    private ManualTimelineAuthorityPolicy.DetailDecision selectDetailTimelineDecision(
            ExpressItem current, List<ManualTimelineAuthorityPolicy.Candidate> stored,
            ExpressQueryResult query, long querySuccessAt) {
        if (query != null && ExpressRepositoryDetailRefresh.isInterface5Automatic(current)) {
            query = ExpressRepositoryAttribution.ownedAccountQuery(repo.database(), current, query.waybill);
        }
        String preferred = preferredDetailProvider(current);
        ArrayList<ManualTimelineAuthorityPolicy.Candidate> candidates = new ArrayList<>();
        if (stored != null) candidates.addAll(stored);
        if (current.isShunFengSource()) {
            ArrayList<ManualTimelineAuthorityPolicy.Candidate> manuals = new ArrayList<>();
            long latestManualEvent = current.statusEventTime > 0L
                    && current.statusEventTime <= System.currentTimeMillis() ? current.statusEventTime : 0L;
            for (ManualTimelineAuthorityPolicy.Candidate candidate : candidates) {
                if (!ManualTimelineAuthorityPolicy.isShunFengManualCandidate(candidate)) continue;
                manuals.add(candidate);
                latestManualEvent = Math.max(latestManualEvent,
                        ExpressRepositoryAttribution.sfHistoryReference(candidate.result));
            }
            ExpressItem accepted = ExpressRepositoryAttribution.sfAcceptedOwner(current, manuals, preferred);
            Map<String, ManualTimelineAuthorityPolicy.Candidate> histories = new LinkedHashMap<>();
            Map<String, Boolean> complete = new LinkedHashMap<>();
            for (ManualTimelineAuthorityPolicy.Candidate candidate : manuals) {
                histories.put(candidate.provider, candidate);
                ExpressQueryResult presentation = ExpressRepositoryAttribution.sfPresentation(accepted, candidate, manuals).result;
                complete.put(candidate.provider, ManualTimelineAuthorityPolicy.detailTimelineComplete(
                        presentation, latestManualEvent) && !ExpressRepositoryAttribution.sfLatestNodeConflict(candidate.result, manuals));
            }
            ManualTimelineAuthorityPolicy.DetailDecision manual =
                    ManualTimelineAuthorityPolicy.selectDetailDecision(histories, complete, preferred);
            if (manual.candidate != null) return new ManualTimelineAuthorityPolicy.DetailDecision(manual.candidate,
                    "only_eligible_history".equals(manual.reason) ? "sf_manual_history" : manual.reason, complete);
            candidates.removeIf(candidate -> candidate == null
                    || !TimelineSlot.isAccount(candidate.provider)
                    && !TimelineSlot.isAutomaticH5(candidate.provider));
        }
        if (ExpressRepositoryDetailRefresh.isInterface5Automatic(current) && Kuaidi100TimelinePolicy.hasTimedTracking(query)) {
            candidates.add(new ManualTimelineAuthorityPolicy.Candidate(TimelineSlot.V5_QUERY,
                    repo.cleanStoredQuery(query, current), querySuccessAt, true));
        }
        candidates = eligibleManualCandidates(current, candidates);
        ExpressQueryResult source = ExpressRepositoryMerge.sourcePackage(current);
        long reference = Kuaidi100TimelinePolicy.latestTimedEventMillis(source);
        if (current.isShunFengSource()) {
            for (ManualTimelineAuthorityPolicy.Candidate candidate : candidates) {
                if (ManualTimelineAuthorityPolicy.isAuthoritative(candidate)) {
                    reference = Math.max(reference,
                            Kuaidi100TimelinePolicy.latestTimedEventMillis(candidate.result));
                }
            }
        }
        if (!current.manuallyAdded && !current.isShunFengSource()) {
            if (!ExpressRepositoryProviders.isProjectedJdParcel(current)) {
                return ManualTimelineAuthorityPolicy.selectAutomaticDetailDecision(candidates, source,
                        accountStatusPresentation(current, query), accountHistoryReference(source, candidates),
                        preferred);
            }
            // 用户 2026-09-27「不算」「收窄」「要求」：账号自己的包（feed、v5_query）有留作第一条签收的评价时，账号的包
            // 只和结构化完成时间当时或之后抓到的非账号包（jd_h5、cn_h5、手动链）按拿掉评价来比；完成之前抓的（这一行没有
            // 结构化完成时间时就是全部）照旧和带着评价的账号包比，不会只因评价被拿掉而赢；这一轮的赢家（账号的包之间照旧
            // 连评价一起排）就是结果。显示的始终是带着评价的那一包；完整与否（给刷新判断用）按拿掉评价来评，与之前一样。
            // 账号的包没有这种评价时排法不变。
            ExpressQueryResult status = accountStatusPresentation(current, query);
            ExpressQueryResult bareSource = ExpressRepository.withoutShoppingReviews(current, source);
            boolean temporaryReview = bareSource != source;
            ArrayList<ManualTimelineAuthorityPolicy.Candidate> bare = new ArrayList<>();
            for (ManualTimelineAuthorityPolicy.Candidate candidate : candidates) {
                ManualTimelineAuthorityPolicy.Candidate stripped = ExpressRepositoryProviders.withoutShoppingReviews(current, candidate);
                bare.add(stripped);
                temporaryReview |= candidate != null && stripped != candidate
                        && TimelineSlot.isAccount(candidate.provider);
            }
            if (!temporaryReview) {
                return ManualTimelineAuthorityPolicy.selectAutomaticDetailDecision(candidates, source,
                        status, accountHistoryReference(source, candidates), preferred);
            }
            long completedAt = ExpressRepositoryProviders.storedSignedAt(current);
            ArrayList<ManualTimelineAuthorityPolicy.Candidate> afterSigning = new ArrayList<>();
            ArrayList<ManualTimelineAuthorityPolicy.Candidate> counted = new ArrayList<>();
            for (int index = 0; index < candidates.size(); index++) {
                ManualTimelineAuthorityPolicy.Candidate candidate = candidates.get(index);
                if (candidate == null) continue;
                if (TimelineSlot.isAccount(candidate.provider)) {
                    afterSigning.add(bare.get(index));
                    counted.add(candidate);
                } else if (completedAt > 0L && candidate.successAt >= completedAt) {
                    afterSigning.add(bare.get(index));
                } else {
                    counted.add(candidate);
                }
            }
            ManualTimelineAuthorityPolicy.DetailDecision completeness =
                    ManualTimelineAuthorityPolicy.selectAutomaticDetailDecision(bare, bareSource,
                            status, accountHistoryReference(bareSource, bare), preferred);
            ManualTimelineAuthorityPolicy.DetailDecision after =
                    ManualTimelineAuthorityPolicy.selectAutomaticDetailDecision(afterSigning, bareSource,
                            status, accountHistoryReference(bareSource, afterSigning), preferred);
            if (after.candidate != null && !TimelineSlot.isAccount(after.candidate.provider)) {
                return completeness.withOutcome(after).withCandidate(ExpressRepositoryProviders.displayedPackage(after.candidate, candidates));
            }
            return completeness.withOutcome(ManualTimelineAuthorityPolicy.selectAutomaticDetailDecision(
                    counted, source, status, accountHistoryReference(source, counted), preferred));
        }
        ManualTimelineAuthorityPolicy.DetailDecision selected =
                ManualTimelineAuthorityPolicy.selectDetailDecision(candidates, reference, preferred);
        ManualTimelineAuthorityPolicy.DetailDecision result = ManualTimelineAuthorityPolicy.selectOverSource(
                selected.candidate, source, preferred, reference);
        return result.candidate != null && "only_eligible_history".equals(result.reason)
                ? selected : result;
    }

    private static long accountHistoryReference(ExpressQueryResult source,
            List<ManualTimelineAuthorityPolicy.Candidate> candidates) {
        long reference = ManualTimelineAuthorityPolicy.latestEventTime(source);
        if (source != null) reference = Math.max(reference, source.statusEventTime);
        for (ManualTimelineAuthorityPolicy.Candidate candidate : candidates) {
            if (ManualTimelineAuthorityPolicy.isAuthoritative(candidate) && TimelineSlot.isAccount(candidate.provider)) {
                reference = Math.max(reference, ManualTimelineAuthorityPolicy.latestEventTime(candidate.result));
            }
        }
        return reference;
    }

    ArrayList<ManualTimelineAuthorityPolicy.Candidate> eligibleManualCandidates(
            ExpressItem owner, List<ManualTimelineAuthorityPolicy.Candidate> candidates) {
        ArrayList<ManualTimelineAuthorityPolicy.Candidate> eligible = new ArrayList<>();
        boolean active = repo.cainiaoManualFallbackActivated(owner);
        if (candidates != null) for (ManualTimelineAuthorityPolicy.Candidate candidate : candidates) {
            if (manualCandidateRejectionReason(owner, candidate, active) == null) eligible.add(candidate);
        }
        return eligible;
    }

    /** The same source boundary governs history, borrowed status and candidate diagnostics. */
    static String manualCandidateRejectionReason(ExpressItem owner,
            ManualTimelineAuthorityPolicy.Candidate candidate, boolean cainiaoFallbackActive) {
        if (candidate == null || candidate.result == null) return "no_tracks";
        if (isForeignManualPackage(owner, candidate.result)) return "foreign_package";
        if (!ManualTimelineAuthorityPolicy.isAuthoritative(candidate)
                && !ManualTimelineAuthorityPolicy.hasStructuredStatus(candidate)) return "provider_not_qualified";
        String provider = TimelineSlot.normalize(candidate.provider);
        if (TimelineSlot.V5_QUERY.equals(provider)
                && !ExpressSourcePolicy.normalizeWaybill(candidate.result.waybill).equals(
                        ExpressSourcePolicy.normalizeWaybill(owner.displayWaybill()))) return "waybill_mismatch";
        if (owner.isAccountOrder() && owner.projectedWaybill.isEmpty()
                && !TimelineSlot.V5_QUERY.equals(provider)) return "unprojected_order";
        if (cainiaoAutomaticNeedsH5Supplement(owner) && !cainiaoFallbackActive) {
            return TimelineSlot.CN_H5.equals(provider) || TimelineSlot.V5_QUERY.equals(provider)
                    ? null : "cainiao_h5_required";
        }
        if (TimelineSlot.JD_H5.equals(provider)
                && !"JingDong".equalsIgnoreCase(owner.sourceProvider)) return "source_policy";
        return null;
    }

    private ExpressQueryResult accountStatusPresentation(ExpressItem owner, ExpressQueryResult query) {
        query = query == null ? null : ExpressRepositoryAttribution.ownedAccountQuery(repo.database(), owner, query.waybill);
        ExpressQueryResult source = ExpressRepositoryMerge.sourcePackage(owner);
        ExpressItem presented = ExpressRepositoryAttribution.restoreAccountActivity(owner, query, true);
        return new ExpressQueryResult(source.waybill, source.courierCode, source.companyName,
                presented.semantic, presented.statusEventTime, source.latestTime, source.latestDetail,
                WorkerStatusProjection.attach(source.tracksJson, WorkerStatusProjection.cached(presented.tracksJson)),
                source.detailUrl, source.phone, source.timelineProvider, source.routeInterface,
                source.routeCredential, source.sourceProvider)
                .withManualStatusEvidence(presented.statusDescription, presented.semantic != StatusSemantic.UNKNOWN);
    }

    ExpressQueryResult automaticSourceTimeline(ExpressItem expectedOwner) {
        ExpressItem current = expectedOwner == null ? null : repo.findManualOwner(expectedOwner.rowId);
        return ExpressRepository.sameOwnerIdentity(current, expectedOwner) ? ExpressRepositoryMerge.sourcePackage(current) : null;
    }

    static boolean cainiaoAutomaticNeedsH5Supplement(ExpressItem owner) {
        ExpressQueryResult source = ExpressRepositoryMerge.sourcePackage(owner);
        return owner != null && !owner.manuallyAdded && owner.isCainiaoSource()
                && source != null && source.semantic != StatusSemantic.UNKNOWN
                && !Kuaidi100TimelinePolicy.hasPickupEvidence(source);
    }

    /** Called after a requested Cainiao H5 attempt failed to reach pickup, before manual work. */
    boolean activateCainiaoManualFallback(
            ExpressItem expectedOwner, ManualQueryOwnerClaim claim) {
        if (expectedOwner == null) return false;
        SQLiteDatabase db = repo.database();
        db.beginTransaction();
        try {
            ExpressItem current = repo.findManualOwner(db, expectedOwner.rowId);
            if (!ExpressRepository.sameOwnerIdentity(current, expectedOwner)
                    || !ExpressRepositoryOwnership.manualQueryOwnerClaimMatches(db, current, claim)
                    || !cainiaoAutomaticNeedsH5Supplement(current)) return false;
            OwnerAttribution attribution = ExpressRepositoryOwnership.currentOwnerAttribution(db, current);
            if (attribution == null) return false;
            ContentValues values = new ContentValues();
            values.put("cainiaoH5FallbackActivatedAtMs", Math.max(1L, System.currentTimeMillis()));
            values.put("cainiaoH5FallbackOwner", attribution.queryKey());
            if (db.update(ExpressDatabase.EXPRESS_TABLE, values, "_id=?",
                    new String[]{Long.toString(current.rowId)}) != 1) return false;
            db.setTransactionSuccessful();
            return true;
        } finally { db.endTransaction(); }
    }

    boolean cainiaoManualFallbackActivated(ExpressItem owner) {
        if (!cainiaoAutomaticNeedsH5Supplement(owner)) return false;
        SQLiteDatabase db = repo.database();
        OwnerAttribution attribution = ExpressRepositoryOwnership.currentOwnerAttribution(db, owner);
        if (attribution == null) return false;
        try (Cursor cursor = db.query(ExpressDatabase.EXPRESS_TABLE,
                new String[]{"cainiaoH5FallbackActivatedAtMs", "cainiaoH5FallbackOwner"},
                "_id=?", new String[]{Long.toString(owner.rowId)}, null, null, null)) {
            return cursor.moveToFirst() && cursor.getLong(0) > 0L
                    && attribution.queryKey().equals(cursor.getString(1));
        }
    }

    static ArrayList<ManualTimelineAuthorityPolicy.Candidate>
            manualTimelineCandidates(SQLiteDatabase db, ExpressItem owner) {
        ArrayList<ManualTimelineAuthorityPolicy.Candidate> candidates = new ArrayList<>();
        if (db == null || owner == null) return candidates;
        try (Cursor cursor = db.query(
                ExpressDatabase.OWNER_MANUAL_TIMELINE_TABLE, null,
                "owner_row_id=? AND normalized_waybill=? AND LOWER(binding_source)=?",
                new String[]{Long.toString(owner.rowId),
                        ExpressSourcePolicy.normalizeWaybill(owner.displayWaybill()),
                        ExpressSourcePolicy.bindingSourceForOwner(
                                owner.stateOwner.isEmpty() ? owner.source : owner.stateOwner)},
                null, null, null)) {
            while (cursor.moveToNext()) {
                candidates.add(ExpressRepositoryProviders.cleanJdCandidate(manualTimelineCandidate(cursor), owner));
            }
        }
        return candidates;
    }

    static ManualTimelineRetryState manualTimelineRetryState(
            SQLiteDatabase db, ExpressItem owner) {
        if (db == null || owner == null) return ManualTimelineRetryState.EMPTY;
        try (Cursor cursor = db.query(
                ExpressDatabase.OWNER_MANUAL_RETRY_TABLE,
                new String[]{"last_attempt_at", "owner_fingerprint",
                        "attempt_token", "active_until"},
                "owner_row_id=? AND normalized_waybill=? AND LOWER(binding_source)=?",
                new String[]{Long.toString(owner.rowId),
                        ExpressSourcePolicy.normalizeWaybill(owner.displayWaybill()),
                        ExpressSourcePolicy.bindingSourceForOwner(
                                owner.stateOwner.isEmpty() ? owner.source : owner.stateOwner)},
                null, null, null, "1")) {
            if (!cursor.moveToFirst()) return ManualTimelineRetryState.EMPTY;
            if (!manualTimelineOwnerFingerprint(owner).equals(
                    ExpressRepository.text(cursor, "owner_fingerprint"))) {
                return ManualTimelineRetryState.EMPTY;
            }
            return new ManualTimelineRetryState(
                    ExpressRepository.number(cursor, "last_attempt_at"),
                    ExpressRepository.text(cursor, "attempt_token"),
                    ExpressRepository.number(cursor, "active_until"));
        }
    }

    static long saturatedAdd(long value, long delta) {
        if (delta <= 0L) return value;
        return value > Long.MAX_VALUE - delta ? Long.MAX_VALUE : value + delta;
    }

    static String manualTimelineOwnerFingerprint(ExpressItem owner) {
        if (owner == null) return "";
        String stateOwner = owner.stateOwner.isEmpty() ? owner.source : owner.stateOwner;
        return ExpressSourcePolicy.source(stateOwner) + "\n" + owner.sourceProvider
                + "\n" + owner.courierCode.toUpperCase(Locale.ROOT);
    }

    ManualTimelineAuthorityPolicy.Candidate manualTimelineCandidate(
            SQLiteDatabase db, ExpressItem owner, String provider) {
        if (db == null || owner == null || ExpressRepository.clean(provider).isEmpty()) return null;
        ManualTimelineAuthorityPolicy.Candidate merged = null;
        try (Cursor cursor = db.query(
                ExpressDatabase.OWNER_MANUAL_TIMELINE_TABLE, null,
                "owner_row_id=? AND normalized_waybill=?",
                new String[]{Long.toString(owner.rowId),
                        ExpressSourcePolicy.normalizeWaybill(owner.displayWaybill())},
                null, null, "success_at ASC")) {
            while (cursor.moveToNext()) {
                if (!provider.equals(TimelineSlot.normalize(ExpressRepository.text(cursor, "provider")))) continue;
                // Legacy aliases belong to this same provider; retain their accumulated history.
                merged = ManualTimelineAuthorityPolicy.mergeSameProvider(merged,
                        ExpressRepositoryProviders.cleanJdCandidate(manualTimelineCandidate(cursor), owner));
            }
        }
        return merged;
    }

    static ManualTimelineAuthorityPolicy.Candidate manualTimelineCandidate(
            Cursor cursor) {
        String provider = TimelineSlot.normalize(ExpressRepository.text(cursor, "provider"));
        ExpressQueryResult result = new ExpressQueryResult(
                ExpressRepository.text(cursor, "waybill"), ExpressRepository.text(cursor, "courier_code"),
                ExpressRepository.text(cursor, "company_name"),
                StatusSemantic.fromStored(ExpressRepository.text(cursor, "status_code"), ""),
                ExpressRepository.number(cursor, "status_event_time"),
                ExpressRepository.text(cursor, "latest_time"), ExpressRepository.text(cursor, "latest_detail"),
                ExpressRepository.text(cursor, "tracks_json"), ExpressRepository.text(cursor, "detail_url"),
                ExpressRepository.text(cursor, "phone"), provider,
                "", "", "")
                .withManualStatusEvidence(
                        ExpressRepository.text(cursor, "status_description"),
                        ExpressRepository.number(cursor, "structured_status") != 0L);
        return sanitizeManualTimelineCandidate(new ManualTimelineAuthorityPolicy.Candidate(
                provider, result, ExpressRepository.number(cursor, "success_at"),
                ManualTimelineAuthorityPolicy.storedCompleteness(
                        provider, ExpressRepository.number(cursor, "complete") != 0L)));
    }

    static ManualTimelineAuthorityPolicy.Candidate sanitizeManualTimelineCandidate(
            ManualTimelineAuthorityPolicy.Candidate candidate) {
        if (candidate == null || candidate.result == null) return candidate;
        ExpressQueryResult result = candidate.result;
        boolean invalidatedMetadata = ExpressTimeline.containsProviderError(result.tracksJson)
                || ExpressStatusNormalizer.isProviderErrorDetail(result.latestDetail);
        if (!invalidatedMetadata) return candidate;
        String tracksJson = ExpressTimeline.mergeJson("[]", result.tracksJson);
        java.util.List<ExpressTimeline.Track> tracks =
                ExpressTimeline.parse(tracksJson, "", "");
        ExpressTimeline.Track latest = tracks.isEmpty() ? null : tracks.get(0);
        String latestTime = result.latestTime;
        String latestDetail = result.latestDetail;
        if (invalidatedMetadata
                || ExpressSourcePolicy.parseEventTime(latestTime) <= 0L
                || latestDetail.isEmpty()) {
            latestTime = latest == null ? "" : latest.time;
            latestDetail = latest == null ? "" : latest.detail;
        }
        StatusSemantic semantic = invalidatedMetadata
                ? StatusSemantic.UNKNOWN : result.semantic;
        long statusEventTime = invalidatedMetadata ? 0L : result.statusEventTime;
        ExpressQueryResult sanitized = new ExpressQueryResult(
                result.waybill, result.courierCode, result.companyName,
                semantic, statusEventTime, latestTime, latestDetail, tracksJson,
                result.detailUrl, result.phone, result.timelineProvider,
                result.routeInterface, result.routeCredential, result.sourceProvider,
                result.carrierNormalization)
                .withCarrierIdentityEvidence(result.carrierIdentityEvidence)
                .withManualStatusEvidence(
                        invalidatedMetadata ? "" : result.statusDescription,
                        !invalidatedMetadata && result.structuredStatusEvidence);
        return new ManualTimelineAuthorityPolicy.Candidate(
                candidate.provider, sanitized, candidate.successAt,
                !invalidatedMetadata && candidate.complete,
                invalidatedMetadata || candidate.providerErrorMetadataInvalidated);
    }

    /**
     * R-29 (AGENTS §9, 2026-09-03, same rule on iOS and Pipi): an automatic account row whose
     * real waybill was projected from a JD order anchors every manual package to its own first
     * timed feed node; a package with older nodes belongs to another parcel (reused waybill).
     */
    static boolean isForeignManualPackage(ExpressItem owner, ExpressQueryResult result) {
        if (owner == null || result == null || owner.manuallyAdded) return false;
        String slot = TimelineSlot.normalize(result.timelineProvider);
        // The order's own packages are never another parcel's history: its v5_query and its own
        // union page (jd_h5). R-29 anchors only the Picker/Online, K100 page and KDNiao packages
        // (audit D1, user 2026-09-25, same exemption as Pipi).
        if (TimelineSlot.isAccount(slot) || TimelineSlot.JD_H5.equals(slot)) return false;
        return ExpressTimeline.isForeignPackage(foreignPackageAnchorAt(owner), result.tracksJson);
    }

    /**
     * D-14 / R-29 diagnostics (audit R10 and D12, user 2026-09-25; iOS rejectForeignManualResult,
     * Pipi foreignPackageDropped): a dropped foreign package is logged with the same event and the
     * lower-case reason on every client.
     */
    static boolean droppedAsForeign(ExpressItem owner, ExpressQueryResult result) {
        if (!isForeignManualPackage(owner, result)) return false;
        ExpressLog.warning("manual.source.skipped",
                "waybillTail", ExpressLog.tail(owner.displayWaybill()),
                "sourceProvider", ExpressLog.source(owner.sourceProvider, owner.manuallyAdded),
                "timelineProvider", TimelineSlot.normalize(result.timelineProvider),
                "result", "foreign_package", "gateReason", "foreign_package",
                "effectiveTrackCount", 0);
        return true;
    }

    private static long foreignPackageAnchorAt(ExpressItem owner) {
        if (owner == null || owner.manuallyAdded
                || !owner.isAccountOrder()
                || !"JingDong".equalsIgnoreCase(owner.sourceProvider)) return 0L;
        long origin = ExpressRepositoryMerge.positiveMinimum(owner.listOriginAtMs,
                ExpressTimeline.accountListOriginAtMillis(owner.tracksJson));
        return origin > 0L ? origin - ExpressTimeline.FOREIGN_PACKAGE_ANCHOR_SLACK_MS : 0L;
    }

    private static long earliestTimedTrackAt(ExpressQueryResult result) {
        if (result == null) return 0L;
        long earliest = 0L;
        for (ExpressTimeline.Track track : ExpressTimeline.parse(result.tracksJson, "", "")) {
            earliest = ExpressRepositoryMerge.positiveMinimum(earliest, ExpressSourcePolicy.parseEventTime(track.time));
        }
        return earliest;
    }
}

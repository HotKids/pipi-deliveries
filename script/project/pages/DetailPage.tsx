import {
  AbortController,
  Button,
  EnvironmentValuesReader,
  ForEach,
  HStack,
  Image,
  List,
  Navigation,
  Section,
  Spacer,
  Text,
  VStack,
  useEffect,
  useMemo,
  useObservable,
  useRef,
  useState,
  type AbortSignal,
  type ScrollPhase,
} from "scripting";
import { accountExternalAppName, fetchAccountExternalAppRoutes, queryJdOrderSupplement } from "../services/account-sync";
import { formatCjkSpacing } from "../services/cjk-spacing";
import { isJdExpressParcel, jdSignCodeVisible, loadCachedJdSignPhoto, readCachedJdEnhancement, refreshJdEnhancement, type JdExpressEnhancement } from "../services/jd-express-enhancement";
import { jdOrderScope, refreshJdOrderHistory, richerOrderTracks } from "../services/jd-order-history";
import { accountKuaidi100URL, kuaidi100MiniProgramURL, shunfengKuaidi100FallbackURL } from "../services/kuaidi100-app-link";
import { trackPhoneText } from "../services/track-phone-links";
import { internationalShipment } from "../services/international-records";
import type { AccountBinding, AppState, PddParcelPart, Shipment, TrackNode } from "../models";
import { repairCainiaoImage } from "../services/cainiao-goods";
import { ProductThumbnail } from "../components/ProductThumbnail";
import { animateSmooth } from "../components/motion";
import { bundledImage } from "../components/bundled-image";
import { iconTileShape } from "../components/icon-tile";
import {
  cachedProductImage,
  currentCainiaoImageCacheKey,
  cloudProductImageCacheKey,
  pddImageCacheKey,
  sourceProductImageCacheKey,
} from "../services/product-image-cache";
import { loadSignCodeImage, warmCachedProductImage, type SignCodeImage } from "../services/product-images";
import { SenderBadge } from "../components/SenderBadge";
import { carrierDisplayName, courierHotline } from "../services/carrier-presentation";
import {
  continueManualShipmentPreview,
  refreshShipmentById,
  shouldRequestDetailProductImage,
  hasActiveAccountOrderProjection,
  type ManualShipmentPreview,
  type DetailEntryObservation,
} from "../services/sync";
import {
  displayWaybill,
  jingDongOrderStagePrepended,
  shipmentDetailCandidateEvidence,
  selectShipmentDetailPresentation,
  selectShipmentDetailTimeline,
  shipmentDetailIncompleteReason,
  shipmentSelectionEvidence,
  unprojectedAccountOrder,
} from "../services/shipment-policy";
import {
  isProviderErrorDetail,
  latestTimelineTrackSemantic,
  normalizeWaybill,
  shipmentDetailPhoneTail,
  shipmentDetailPresentationStatus,
  statusTextTint,
  timedTracks,
  trackDisplayDetail,
  timelineLatestEventAt,
  timelineLatestTrackAt,
  waybillSuffix,
} from "../services/status";
import { commitTargetShipmentRefresh, readAppStateSnapshot, recordShipmentDetailSelection, saveCloudPddParcelSource, setShipmentNote, setShipmentProductName, visibleShipments } from "../services/storage";
import { ShipmentLifecycleChangedError, shipmentLifecycleKey } from "../services/shipment-lifecycle";
import { requestWidgetReload } from "../services/widgets";
import { cloudPddParcelAppURL, displayedPlatformFields, hasPddParcelSource, samePlatformTarget } from "../services/platform-parcel-merge";
import { pddParcelAppURL, pddParcelNativeAppURL } from "../services/platform-parcel-data";
import { pddParcelDetails } from "../services/pdd-parcel-details";
import { onPlatformAccountsChanged, platformSession } from "../services/platform-accounts";
import { presentPddParcelH5 } from "../services/platform-web-parcels";
import { cloudParcelMetadataForCache, readCachedCloudParcelMetadata, readCloudParcelMetadata, recordCloudParcelMetadata,
  type CloudParcelDetails } from "../services/cloud-parcel-metadata";
import { readCachedParcelCloudJdOrder, readCachedParcelCloudJdTitle, readCachedParcelCloudPddLink, synchronizeParcelCloudRecords } from "../services/parcel-cloud-sync";
import { needsParcelDetailFields, refreshParcelDetailFields } from "../services/parcel-detail-fields";
import { gatewayCredentialForLocalCache, gatewayCredentialGeneration, onGatewayCredentialChanged } from "../services/credentials";
import { GatewayError } from "../services/gateway";
import { SCRIPT_BUILD_TRACK } from "../services/build-track";
import { parcelActivityContent } from "../services/parcel-pickup";
import { timelineTimeParts } from "../services/time-presentation";
import { preferNewerShipment } from "../services/ui-state";
import { manualPreviewNeedsDetailRefresh } from "../services/manual-preview";
import { needsManualPhoneTail } from "../services/jt-h5";
import { copyText } from "../services/clipboard";
import {
  detailPullToast,
  manualDetailRefreshToast,
  noteSavedToast,
  noteSaveFailedToast,
  transientToast,
} from "../services/ui-feedback";
import { EXPRESS_TOAST_COPY, jdRiskControlRetryText } from "../services/express-toast-copy";
import {
  createDiagnosticFlowId,
  diagnosticErrorDetails,
  diagnosticHandle,
  diagnosticProviderWord,
  writeDiagnostic,
  type DiagnosticDetails,
} from "../services/logger";

/** 手动加件的查询链还没跑完时，状态词与轨迹区都写这个（用户定 2026-09-08 方案 2）。 */
const MANUAL_QUERY_IN_FLIGHT_TEXT = "查询中";
const EMPTY_ATTACHED_ORDERS: readonly Shipment[] = [];
const DETAIL_SOURCES: Readonly<Record<string, readonly [string, string] | undefined>> = {
  kuaidi100: ["快递 100", "sources/kuaidi100.png"],
  pinduoduo: ["拼多多", "platform-accounts/pinduoduo.png"],
  cainiao: ["菜鸟", "platform-accounts/cainiao.png"],
  jingdong: ["京东", "couriers/jdshopping.png"],
  shunfeng: ["顺丰", "sources/sfexpress.png"],
};
type DetailCloudState = { scope: string; details?: CloudParcelDetails };
const PREFETCH_DETAIL_TTL_MS = 15_000;
const WARM_DETAIL_CLOUD_CACHE_LIMIT = 64;
type PrefetchedDetailEntry = Readonly<{
  shipmentId: string;
  cloudWaybill: string;
  cloudLifecycle: string;
  credential: ReturnType<typeof gatewayCredentialForLocalCache>;
  metadata?: CloudParcelDetails["metadata"];
  pddLink?: CloudParcelDetails["pddLink"];
  atMs: number;
}>;
let prefetchedDetailEntry: PrefetchedDetailEntry | null = null;
const warmDetailCloudCache = new Map<string, PrefetchedDetailEntry>();
let warmDetailCredentialSubscribed = false;
function rememberWarmDetailEntry(entry: PrefetchedDetailEntry): void {
  if (!warmDetailCredentialSubscribed && typeof onGatewayCredentialChanged === "function") {
    warmDetailCredentialSubscribed = true;
    try {
      onGatewayCredentialChanged(() => {
        warmDetailCloudCache.clear();
        prefetchedDetailEntry = null;
      });
    } catch {
      /* optional in isolated tests */
    }
  }
  warmDetailCloudCache.delete(entry.shipmentId);
  warmDetailCloudCache.set(entry.shipmentId, entry);
  while (warmDetailCloudCache.size > WARM_DETAIL_CLOUD_CACHE_LIMIT) {
    const oldest = warmDetailCloudCache.keys().next().value;
    if (typeof oldest !== "string") break;
    warmDetailCloudCache.delete(oldest);
  }
}
let prefetchDetailController: AbortController | null = null;
let prefetchDetailTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Warms local cache metadata and persisted product thumbnail asynchronously for ONLY the tapped
 * shipment during navigation entry, keeping the tap handler and DetailPage first paint free of
 * synchronous Keychain, directory, and image-decoding work.
 */
export function prefetchShipmentDetailEntry(
  shipment: Shipment,
  visibleRows?: readonly Shipment[],
): void {
  if (prefetchDetailTimer !== null) {
    clearTimeout(prefetchDetailTimer);
    prefetchDetailTimer = null;
  }
  prefetchDetailController?.abort();
  const controller = new AbortController();
  prefetchDetailController = controller;
  const shipmentId = shipment.identity.id;
  prefetchDetailTimer = setTimeout(() => {
    prefetchDetailTimer = null;
    if (controller.signal.aborted) return;
    const waybill = displayWaybill(shipment);
    const normalizedWaybill = normalizeWaybill(waybill);
    const localPddURL = !unprojectedAccountOrder(shipment)
      ? pddParcelAppURL(shipment.pddImport, normalizedWaybill) : "";
    const targetCloudWaybill = SCRIPT_BUILD_TRACK === "formal" &&
        (needsParcelDetailFields(shipment) || !localPddURL) && !unprojectedAccountOrder(shipment)
      ? normalizedWaybill : "";
    const targetLifecycle = shipmentLifecycleKey(shipment);
    const credential = /^[A-Z0-9]{6,64}$/.test(targetCloudWaybill) ? gatewayCredentialForLocalCache() : null;
    let metadata: CloudParcelDetails["metadata"];
    let pddLink: CloudParcelDetails["pddLink"];
    if (credential && !credential.rejected && targetCloudWaybill) {
      try {
        const rows = visibleRows ?? visibleShipments(readAppStateSnapshot().state);
        const matches = rows.filter(item =>
          !unprojectedAccountOrder(item) && normalizeWaybill(displayWaybill(item)) === targetCloudWaybill);
        if (matches.length === 1 && shipmentLifecycleKey(matches[0]) === targetLifecycle) {
          metadata = readCachedCloudParcelMetadata(credential.scope, JSON.stringify([targetCloudWaybill, targetLifecycle]));
        }
      } catch { /* Optional prefetch skips unavailable state. */ }
      try {
        pddLink = readCachedParcelCloudPddLink(credential.scope, targetCloudWaybill);
      } catch { /* Optional prefetch skips unavailable link cache. */ }
    }
    if (controller.signal.aborted) return;
    prefetchedDetailEntry = {
      shipmentId,
      cloudWaybill: targetCloudWaybill,
      cloudLifecycle: targetLifecycle,
      credential,
      metadata,
      pddLink,
      atMs: Date.now(),
    };
    rememberWarmDetailEntry(prefetchedDetailEntry);
    const directKey = sourceProductImageCacheKey(shipment);
    const cainiaoKey = !directKey ? currentCainiaoImageCacheKey(shipment) : "";
    const pddKey = !directKey && !cainiaoKey && shipment.platformFields?.pddImage
      ? pddImageCacheKey(shipment) : "";
    const cloudImageURL = metadata?.productImageURL || "";
    const cloudKey = !directKey && !cainiaoKey && !pddKey && credential && !credential.rejected && cloudImageURL
      ? cloudProductImageCacheKey(shipment, credential.scope, cloudImageURL) : "";
    const imageKey = directKey || cainiaoKey || pddKey || cloudKey;
    if (imageKey && !cachedProductImage(imageKey) && typeof warmCachedProductImage === "function") {
      void warmCachedProductImage(imageKey, controller.signal).catch(() => undefined);
    }
  }, 0);
}

export function DetailPage(props: {
  shipment: Shipment;
  visibleShipments: readonly Shipment[];
  persistedShipment?: boolean;
  accountBinding?: AccountBinding;
  manualPreview?: ManualShipmentPreview | null;
  refreshOnAppear?:
    | "manual_submit"
    | "identity_projection"
    | "detail_open"
    | false;
  onStateChange?: (state: AppState, shipment: Shipment) => void;
  /** 归属-2：挂靠在这一行后面的投影订单；只用来在详情页接上它们更早的订单阶段节点。 */
  attachedOrders?: readonly Shipment[];
}) {
  const [shipment, setShipment] = useState(props.shipment);
  const [notice, setNotice] = useState("");
  const [detailPostPaintReady, setDetailPostPaintReady] = useState(
    () => prefetchedDetailEntry?.shipmentId === props.shipment.identity.id &&
      Date.now() - prefetchedDetailEntry.atMs < PREFETCH_DETAIL_TTL_MS,
  );
  const [cloud, setCloud] = useState<DetailCloudState | undefined>(undefined);
  const pendingWhileScrolling = useRef<{ moving: boolean; shipment?: Shipment; cloud?: DetailCloudState }>({ moving: false });
  function showShipment(updated: Shipment) {
    const pending = pendingWhileScrolling.current;
    if (pending.moving) {
      pending.shipment = pending.shipment ? preferNewerShipment(pending.shipment, updated) : updated;
    } else {
      setShipment(current => preferNewerShipment(current, updated));
    }
  }
  function showCloud(updated: DetailCloudState) {
    if (pendingWhileScrolling.current.moving) pendingWhileScrolling.current.cloud = updated;
    else setCloud(updated);
  }
  function onScrollPhaseChange(_: ScrollPhase, phase: ScrollPhase) {
    if (phase !== "idle") {
      pendingWhileScrolling.current.moving = true;
      return;
    }
    const { shipment: nextShipment, cloud: nextCloud } = pendingWhileScrolling.current;
    pendingWhileScrolling.current = { moving: false };
    if (nextShipment) showShipment(nextShipment);
    if (nextCloud) showCloud(nextCloud);
  }
  const cloudAbortRef = useRef<AbortController | null>(null);
  const [openingExternalApp, setOpeningExternalApp] = useState(false);
  const externalAppAbortRef = useRef<AbortController | null>(null);
  const accountBindingRef = useRef(props.accountBinding);
  useEffect(() => {
    setOpeningExternalApp(false);
    return () => {
      externalAppAbortRef.current?.abort();
      externalAppAbortRef.current = null;
    };
  }, [shipment.identity.id, shipment.identity.sourceProvider, shipment.identity.sourceId]);
  async function editNote() {
    if (!props.persistedShipment) return;
    // D247: an edit ends with note.edit.completed, Pipi's event and results (committed, cancelled); failures keep
    // their own lines.
    const editStartedAt = Date.now();
    const editEnd = (result: "committed" | "cancelled") => writeDiagnostic("note.edit.completed", {
      stage: "commit", result, persisted: result === "committed", durationMs: Date.now() - editStartedAt,
    });
    let value: string | null;
    try {
      value = await Dialog.prompt({
        title: "编辑备注",
        message: "清空后保存可删除备注",
        defaultValue: shipment.note || "",
        placeholder: "请输入备注",
        cancelLabel: "取消",
        confirmLabel: "保存",
      });
    } catch (error) {
      writeDiagnostic("detail.note.prompt_failed", diagnosticErrorDetails(error), "warning");
      setNotice(EXPRESS_TOAST_COPY.userNoteUnavailable);
      return;
    }
    if (value == null) {
      editEnd("cancelled");
      return;
    }
    try {
      const state = setShipmentNote(shipment, value);
      editEnd("committed");
      const updated = state.shipments.find((item) => item.identity.id === shipment.identity.id);
      if (updated) {
        setNotice(noteSavedToast(value));
        setShipment(updated);
        props.onStateChange?.(state, updated);
      }
      requestWidgetReload();
      if (typeof synchronizeParcelCloudRecords === "function") {
        void synchronizeParcelCloudRecords().catch(() => undefined);
      }
    } catch (error) {
      writeDiagnostic("detail.note.save_failed", diagnosticErrorDetails(error), "warning");
      setNotice(noteSaveFailedToast(error));
    }
  }

  async function editProductName() {
    // D247: the product name edit ends with one line like the note edit.
    const editStartedAt = Date.now();
    const displayedName = (typeof rawPlatformFields !== "undefined" ? rawPlatformFields.title : platformFields.title) || "";
    const editEnd = (result: "committed" | "cancelled") => writeDiagnostic("detail.product_name.completed", {
      stage: "commit", result, persisted: result === "committed", durationMs: Date.now() - editStartedAt,
    });
    let value: string | null;
    try {
      value = await Dialog.prompt({
        title: "编辑商品名",
        message: "清空后恢复平台提供的商品名。",
        defaultValue: displayedName,
        placeholder: "请输入商品名",
        cancelLabel: "取消",
        confirmLabel: "保存",
      });
    } catch (error) {
      writeDiagnostic("detail.product_name.prompt_failed", {
        ...diagnosticErrorDetails(error),
      }, "warning");
      return;
    }
    if (value == null) {
      editEnd("cancelled");
      return;
    }
    try {
      const state = setShipmentProductName(shipment, value, Date.now(), displayedName);
      editEnd("committed");
      const updated = state.shipments.find(
        (item) => item.identity.id === shipment.identity.id,
      );
      if (updated) {
        setShipment(updated);
        props.onStateChange?.(state, updated);
        setNotice("商品名已更新");
      }
      requestWidgetReload();
      if (typeof synchronizeParcelCloudRecords === "function") {
        void synchronizeParcelCloudRecords().catch(() => undefined);
      }
    } catch (error) {
      writeDiagnostic("detail.product_name.save_failed", diagnosticErrorDetails(error), "warning");
      setNotice(error instanceof ShipmentLifecycleChangedError
        ? "快递已更新，请重新打开后编辑" : "保存失败，请稍后重试");
    }
  }
  const [loadingManualDetail, setLoadingManualDetail] = useState(
    props.refreshOnAppear === "manual_submit",
  );
  const refreshGenerationRef = useRef(0);
  const refreshInFlightRef = useRef<Promise<Shipment | undefined> | null>(null);
  const refreshAbortRef = useRef<AbortController | null>(null);
  const productImageRequestRef = useRef<Promise<void> | null>(null);
  const detailEntryRef = useRef<DetailEntryObservation | undefined>(undefined);
  const pullInFlightRef = useRef<Promise<Shipment | undefined> | null>(null);
  const joinedJdPullRef = useRef(false);
  const recordedSelectionKeyRef = useRef("");
  const attachedOrders = props.attachedOrders ?? EMPTY_ATTACHED_ORDERS;
  const detailPresentation = useMemo(
    () => selectShipmentDetailPresentation(shipment, attachedOrders),
    [shipment, attachedOrders],
  );
  const orderScope = detailPostPaintReady && props.persistedShipment && !internationalShipment(shipment)
    ? jdOrderScope(shipment, detailPresentation.tracks) : "";
  const [jdOrderDetail, setJdOrderDetail] = useState<{ scope: string; tracks: TrackNode[] } | null>(null);
  // The overlay must not become a stored carrier selection or change the order's status.
  const detailTimeline = useMemo(() => {
    if (!orderScope || jdOrderDetail?.scope !== orderScope) return detailPresentation;
    const tracks = richerOrderTracks(detailPresentation.tracks, jdOrderDetail.tracks);
    return tracks === detailPresentation.tracks ? detailPresentation : { ...detailPresentation, tracks };
  }, [detailPresentation, orderScope, jdOrderDetail]);
  const displayTracks = useMemo(() => detailTimeline.tracks.filter(
    (track) => Boolean(track.detail.trim()) && !isProviderErrorDetail(track.detail),
  ), [detailTimeline]);
  const trackRows = useMemo(() => displayTracks.map((track, index) => ({
    id: `${track.timeText}:${track.detail}:${index}`,
    track,
    time: timelineTimeParts(track.timeText),
  })), [displayTracks]);
  const observableTracks = useObservable(() => trackRows);
  useEffect(() => { observableTracks.setValue(trackRows); }, [trackRows]);
  // 计数与渲染是两件事：渲染保留来源返回的每一行（AGENTS §9），可比较的「有效轨迹数」只数带时间的
  // 节点。sync.ts 的同名字段本来就用 timedTracks，Pipi 的 ExpressRepository.loadLocalDetail 也用
  // ExpressDetailTimelinePolicy.timedTrackCount(detailTracks)；页面自己再数一遍会让同一个包裹在
  // 诊断日志里出现两个「详情轨迹 N」。
  const effectiveTrackCount = useMemo(() => timedTracks(detailTimeline.tracks).length, [detailTimeline]);
  const incompleteReason = useMemo(() => shipmentDetailIncompleteReason(shipment), [shipment]);
  const detailComplete = incompleteReason === null;
  const latestTrackSemantic = useMemo(() => latestTimelineTrackSemantic(detailTimeline.tracks), [detailTimeline.tracks]);
  // The read-side display decision, recorded once per change rather than per render. Pipi emits
  // the same two events from ExpressRepository.loadLocalDetail; without them no log line says
  // which package the sheet is actually showing, or what it was weighed against.
  const selectionSignature = [
    String(shipment.updatedAtMs),
    detailTimeline.provider,
    String(detailTimeline.complete === true),
    String(displayTracks.length),
    String(effectiveTrackCount),
    String(detailComplete),
    incompleteReason || "",
    shipment.timeline.semantic,
    latestTrackSemantic,
    detailTimeline.latestTimeText,
  ].join("|");
  useEffect(() => {
    // Same keys as sync.ts shipmentDiagnosticDetails so every express line reads alike; that
    // helper is module-private there, and importing sync into a page would be a heavy cycle.
    const identity = {
      // D125: one flow id for this read's selection and its candidates.
      flowId: createDiagnosticFlowId("detail-read"),
      waybillTail: waybillSuffix(displayWaybill(shipment)),
      automatic: !shipment.identity.manuallyAdded,
      sourceProvider: String(shipment.identity.sourceProvider || "")
        .trim()
        .toLowerCase(),
      carrierCode: String(shipment.identity.courierCode || "").trim().toUpperCase(),
      statusSemantic: String(shipment.timeline.semantic || "").trim().toUpperCase(),
      trigger: "cache_read",
    };
    const candidates = [
      ...(shipment.sourceTimeline ? [shipment.sourceTimeline] : []),
      ...(shipment.manualTimelines || []),
    ];
    // D181 (D24, D139): the candidates are folded into the selection line as one compact map, one fragment per
    // package: provider, selected / available / empty, effective node count, full / part, the gate reason (ok when
    // eligible) and how far its newest node is ahead (a) of or behind (b) the selected package, in minutes.
    const selectedLatestAt = timelineLatestTrackAt(detailTimeline);
    const candidateMap = candidates.slice(0, 16).map((candidate) => {
      const count = timedTracks(candidate.tracks).length;
      const evidence = shipmentDetailCandidateEvidence(shipment, candidate);
      const latestAt = timelineLatestTrackAt(candidate);
      const lagMinutes = latestAt > 0 && selectedLatestAt > 0 ? Math.round((latestAt - selectedLatestAt) / 60_000) : 0;
      const state = candidate.provider === detailTimeline.provider ? "selected" : count > 0 ? "available" : "empty";
      return [diagnosticProviderWord(candidate.provider), state, String(Math.min(count, 9999)),
        candidate.complete === true || evidence.detailComplete ? "full" : "part", evidence.gateReason || "ok",
        lagMinutes === 0 ? "0" : `${lagMinutes > 0 ? "a" : "b"}${Math.abs(lagMinutes)}`].join(":");
    }).join(",");
    writeDiagnostic("detail.timeline.selected", {
      ...identity,
      ...shipmentSelectionEvidence(shipment),
      stage: "detail_refresh",
      detailTimelineProvider: detailTimeline === detailPresentation ? detailTimeline.provider : "jd_order",
      detailComplete,
      incompleteReason: incompleteReason ?? undefined,
      latestTrackSemantic,
      latestEventAtMs: timelineLatestEventAt(detailTimeline),
      latestTrackAtMs: timelineLatestTrackAt(detailTimeline),
      feedEventAtMs: shipment.sourceTimeline ? timelineLatestEventAt(shipment.sourceTimeline) : 0,
      statusEventAtMs: detailTimeline.statusEventAtMs || 0,
      orderStagePrepended: jingDongOrderStagePrepended(shipment, attachedOrders, detailPresentation),
      detailEffectiveTrackCount: effectiveTrackCount,
      result: effectiveTrackCount === 0
        ? "no_result"
        : detailComplete
        ? "complete"
        : "partial",
      candidateCount: candidates.length,
      availableCandidateCount: candidates.filter(
        (timeline) => timedTracks(timeline.tracks).length > 0,
      ).length,
      ...(candidateMap ? { candidateMap } : {}),
      selected: true,
    });
    // The package on screen becomes the sticky selection (audit D7, adopted 2026-09-25). A manual query
    // preview is not a stored row and records nothing.
    const selectionProvider = detailTimeline.provider.trim().toLowerCase();
    const selectionWaybill = normalizeWaybill(detailTimeline.waybill || displayWaybill(shipment));
    const selectionKey = `${shipment.identity.id}|${selectionProvider}|${selectionWaybill}`;
    const selectionUnchanged =
      !selectionProvider ||
      recordedSelectionKeyRef.current === selectionKey ||
      (shipment.detailSelection?.provider.trim().toLowerCase() === selectionProvider &&
        (!shipment.detailSelection.waybill ||
          normalizeWaybill(shipment.detailSelection.waybill) === selectionWaybill));
    if (!selectionUnchanged) {
      if (!props.manualPreview) {
        try {
          recordShipmentDetailSelection(shipment.identity.id);
          recordedSelectionKeyRef.current = selectionKey;
        } catch (error) {
          writeDiagnostic("detail.selection.record_failed", diagnosticErrorDetails(error), "warning");
        }
      }
    } else {
      recordedSelectionKeyRef.current = selectionKey;
    }
  }, [shipment.identity.id, selectionSignature]);
  // 承运商只有一份：identity。列表行、小组件、通知都读它，repairProjectedShipmentCarrier 也只维护
  // 它（D-6）。详情页曾在 kuaidi100_h5 包裹上改读包裹自带的承运商，那份是抓取当时写死的，修复过的
  // identity 不会回头改它，于是同一单在列表里是真承运商、在详情页仍是泄漏的京东快递。
  const syncedInternational = internationalShipment(shipment);
  const hotline = courierHotline(
    shipment.identity.courierCode,
    shipment.identity.companyName,
  );
  const waybill = displayWaybill(shipment);
  const localPddAppURL = props.persistedShipment && !unprojectedAccountOrder(shipment)
    ? pddParcelAppURL(shipment.pddImport, normalizeWaybill(waybill)) : "";
  // 用户定 2026-09-08 方案 2：手动加件先建行再跳详情页，picker 之后的级别是在页面打开之后才跑的
  // （实测尾号 2410 空窗 3.2 s、尾号 1107 空窗 8 s）。链条没跑完的这段不能写「暂无状态 · 暂无物流
  // 轨迹」——那读起来像查不到；写「查询中」。跑完还是没有轨迹时，照旧回到「暂无」。
  const presentationStatus = shipmentDetailPresentationStatus(
    shipment,
    detailTimeline,
  );
  const statusColor = statusTextTint(presentationStatus.semantic, { label: presentationStatus.text });
  const statusText = loadingManualDetail &&
      presentationStatus.semantic === "UNKNOWN"
    ? MANUAL_QUERY_IN_FLIGHT_TEXT
    : presentationStatus.text;
  const phoneTail = shipmentDetailPhoneTail(shipment);
  const needsExtraFields = needsParcelDetailFields(shipment);
  // An international parcel reads the shared cloud product name and image like any other parcel
  // (2026-11-20 review, part 3 rule 4).
  const cloudWaybill = SCRIPT_BUILD_TRACK === "formal" && props.persistedShipment &&
      (needsExtraFields || !localPddAppURL) && !unprojectedAccountOrder(shipment)
    ? normalizeWaybill(displayWaybill(shipment)) : "";
  const canReadSyncLocalCache = typeof detailPostPaintReady === "boolean" ? detailPostPaintReady : true;
  const cloudLifecycle = shipmentLifecycleKey(shipment);
  const prefetchedMatch = typeof prefetchedDetailEntry === "object" && prefetchedDetailEntry !== null &&
      prefetchedDetailEntry.shipmentId === shipment.identity.id &&
      prefetchedDetailEntry.cloudWaybill === cloudWaybill &&
      prefetchedDetailEntry.cloudLifecycle === cloudLifecycle &&
      prefetchedDetailEntry.credential?.generation === gatewayCredentialGeneration() &&
      Date.now() - prefetchedDetailEntry.atMs < PREFETCH_DETAIL_TTL_MS
    ? prefetchedDetailEntry : undefined;
  const rawWarmEntry = !canReadSyncLocalCache && typeof warmDetailCloudCache !== "undefined"
    ? warmDetailCloudCache.get(shipment.identity.id)
    : undefined;
  const warmCachedEntry = prefetchedMatch ?? (rawWarmEntry &&
      rawWarmEntry.cloudWaybill === cloudWaybill &&
      rawWarmEntry.cloudLifecycle === cloudLifecycle &&
      rawWarmEntry.credential?.generation === gatewayCredentialGeneration()
    ? rawWarmEntry
    : undefined);
  const cloudCredential = /^[A-Z0-9]{6,64}$/.test(cloudWaybill)
    ? (warmCachedEntry ? warmCachedEntry.credential : canReadSyncLocalCache ? gatewayCredentialForLocalCache() : null)
    : null;
  const cloudGeneration = cloudCredential?.generation ?? null;
  const cloudParcel = JSON.stringify([cloudWaybill, cloudLifecycle]);
  const cloudScope = cloudCredential ? JSON.stringify([cloudGeneration, cloudParcel]) : "";
  const initialCloudMetadata = useMemo(() => {
    if (!cloudCredential || cloudCredential.rejected) return undefined;
    if (warmCachedEntry?.metadata) {
      return ownsCloudWaybill(props.visibleShipments) ? warmCachedEntry.metadata : undefined;
    }
    if (!canReadSyncLocalCache) return undefined;
    try {
      const metadata = readCachedCloudParcelMetadata(cloudCredential.scope, cloudParcel);
      if (metadata && ownsCloudWaybill(props.visibleShipments)) return metadata;
    } catch { /* Shipment state or the optional cache may be temporarily unavailable. */ }
    return undefined;
  }, [canReadSyncLocalCache, cloudScope, cloudCredential?.rejected, warmCachedEntry, props.visibleShipments]);
  const restoredPddLink = useMemo(() => {
    if (!cloudCredential || cloudCredential.rejected || !cloudWaybill) return undefined;
    if (warmCachedEntry?.pddLink) return warmCachedEntry.pddLink;
    if (!canReadSyncLocalCache) return undefined;
    try {
      return readCachedParcelCloudPddLink(cloudCredential.scope, cloudWaybill);
    } catch { return undefined; }
  }, [canReadSyncLocalCache, cloudCredential?.scope, cloudCredential?.rejected, cloudWaybill, warmCachedEntry]);
  const restoredCloud = initialCloudMetadata || restoredPddLink
    ? { ...(initialCloudMetadata ? { metadata: initialCloudMetadata } : {}), ...(restoredPddLink ? { pddLink: restoredPddLink } : {}) }
    : undefined;
  const cloudDetails: CloudParcelDetails | undefined = cloudCredential?.rejected
    ? undefined : (cloud?.scope === cloudScope ? cloud.details : restoredCloud);
  const pddExternalAppURL = localPddAppURL || cloudPddParcelAppURL(shipment, cloudDetails?.pddLink);
  const pddOrigin = hasPddParcelSource(shipment) ||
    (samePlatformTarget(props.shipment, shipment) && hasPddParcelSource(props.shipment));
  const accountExternalAppURL = props.persistedShipment
    ? accountKuaidi100URL(shipment, shipment, accountBindingRef.current, props.accountBinding) : "";
  const manualExternalAppURL = props.persistedShipment && shipment.identity.manuallyAdded
    ? kuaidi100MiniProgramURL(displayWaybill(shipment)) : "";
  const externalAppName = syncedInternational ? "" : pddExternalAppURL || pddOrigin ? "拼多多" :
    manualExternalAppURL || accountExternalAppURL ? "快递 100" : accountExternalAppName(shipment);
  const source = pddOrigin ? "pinduoduo" : shipment.identity.manuallyAdded ? "kuaidi100" :
    String(shipment.identity.sourceProvider || "").toLowerCase();
  const detailSource = syncedInternational ? undefined : DETAIL_SOURCES[source];
  const detailSourceIcon = detailSource && bundledImage(detailSource[1]);
  const jdScope = detailPostPaintReady && !syncedInternational && isJdExpressParcel(shipment) && waybill
    ? JSON.stringify([cloudLifecycle, waybill, shipment.timeline.semantic, shipment.forcedCompletedAtMs]) : "";
  const [jdDetail, setJdDetail] = useState<{ scope: string; signCode: string; productName?: string; photo: UIImage | null } | null>(null);
  const jdCurrent = jdDetail?.scope === jdScope ? jdDetail : null;
  const jdOrderTitle = useMemo(() =>
    canReadSyncLocalCache && props.persistedShipment && source === "jingdong" && SCRIPT_BUILD_TRACK === "formal"
      ? readCachedParcelCloudJdTitle(shipment, readOwnerState()) : undefined,
    [canReadSyncLocalCache, props.persistedShipment, source, shipment, cloudGeneration, cloudDetails]);
  const rawPlatformFields = displayedPlatformFields(shipment, Date.now(), cloudDetails?.metadata, jdOrderTitle);
  rawPlatformFields.title ||= jdCurrent?.productName;
  const platformFields = { ...rawPlatformFields, title: formatCjkSpacing(rawPlatformFields.title) };
  const cloudImageProp = useMemo(() => {
    // An order without a waybill uses its authenticated snapshot, never a waybill metadata request.
    const credential = cloudCredential ?? (jdOrderTitle?.productImageURL ? gatewayCredentialForLocalCache() : null);
    return credential && !credential.rejected && platformFields.productImageURL
      ? { url: platformFields.productImageURL, scope: credential.scope } : undefined;
  }, [cloudCredential?.scope, cloudCredential?.rejected, platformFields.productImageURL, jdOrderTitle?.productImageURL]);
  const imageDiagnostics = useMemo<DiagnosticDetails>(() => ({
    ...(unprojectedAccountOrder(shipment)
      ? { ownerFingerprint: diagnosticHandle("order", shipment.identity.sourceId) }
      : { waybillTail: waybillSuffix(waybill) }),
    ...(shipment.identity.courierCode ? { carrierCode: shipment.identity.courierCode.trim().toUpperCase() } : {}),
    ...(shipment.identity.sourceProvider ? { sourceProvider: shipment.identity.sourceProvider.trim().toLowerCase() } : {}),
  }), [shipment, waybill]);
  const [jdPull, setJdPull] = useState(0);
  const [jdAccount, setJdAccount] = useState(0);
  const [pddAccount, setPddAccount] = useState(0);
  useEffect(() => {
    if (!shipment.pddImport?.details) return;
    return onPlatformAccountsChanged(platform => {
      if (platform === "pinduoduo") setPddAccount(n => n + 1);
    });
  }, [shipment.pddImport?.details]);
  const pddDetails = useMemo(() => detailPostPaintReady ? pddParcelDetails(shipment) : undefined,
    [detailPostPaintReady, shipment, pddAccount]);
  const signCode = pddDetails?.signCode || (jdCurrent && jdSignCodeVisible(shipment) ? jdCurrent.signCode : "");
  const signImage = pddDetails?.signImageUrl;
  const jdSignPhoto = jdCurrent?.photo ?? null;
  const signScope = signImage ? JSON.stringify([shipment.pddImport?.details?.association, signImage]) : "";
  const [pddPhoto, setPddPhoto] = useState<{ scope: string; image: SignCodeImage } | null>(null);
  const pddPreview = pddPhoto?.scope === signScope ? pddPhoto.image : null;
  function currentSignImage() {
    try {
      const current = readOwnerState().shipments.find(row => row.identity.id === shipment.identity.id);
      return !!current && samePlatformTarget(shipment, current) &&
        current.pddImport?.details?.association === shipment.pddImport?.details?.association &&
        pddParcelDetails(current)?.signImageUrl === signImage;
    } catch { return false; }
  }
  useEffect(() => {
    if (pddPreview) return;
    if (pddPhoto) setPddPhoto(null);
    if (!signImage) return;
    const controller = new AbortController();
    void loadSignCodeImage(signImage, controller.signal).then(image => {
      if (image && !controller.signal.aborted && currentSignImage()) setPddPhoto({ scope: signScope, image });
    });
    return () => controller.abort();
  }, [signScope, shipment.updatedAtMs]);
  useEffect(() => {
    if (!jdScope && !orderScope) return;
    let generation = platformSession("jingdong")?.generation;
    return onPlatformAccountsChanged(platform => {
      if (platform !== "jingdong") return;
      const next = platformSession(platform)?.generation;
      if (generation === next) return;
      generation = next;
      setJdDetail(null);
      setJdOrderDetail(null);
      setJdAccount(n => n + 1);
    });
  }, [jdScope, orderScope]);
  const previousOrderPull = useRef(0);
  useEffect(() => {
    if (!orderScope) return;
    const controller = new AbortController();
    const forced = jdPull !== previousOrderPull.current;
    previousOrderPull.current = jdPull;
    const current = () => {
      const rows = visibleShipments(readOwnerState()).filter(row => row.identity.id === shipment.identity.id);
      return rows.length === 1 && jdOrderScope(rows[0], selectShipmentDetailPresentation(rows[0]).tracks) === orderScope;
    };
    void (async () => {
      await refreshInFlightRef.current;
      if (controller.signal.aborted) return;
      const base = readOwnerState();
      const target = base.shipments.find(row => row.identity.id === shipment.identity.id);
      if (!target || !current()) return;
      const tracks = await refreshJdOrderHistory(target, selectShipmentDetailPresentation(target).tracks, forced, controller.signal, current, async active => {
        const result = await queryJdOrderSupplement(target, controller.signal);
        if (!result || !active()) return;
        if (result.shipment !== target) {
          const commit = commitTargetShipmentRefresh(base, result.shipment, Date.now());
          if (!commit.applied) return;
          const updated = commit.state.shipments.find(row => row.identity.id === target.identity.id);
          if (!updated) return;
          showShipment(updated);
          props.onStateChange?.(commit.state, updated);
          requestWidgetReload();
          if (updated.platformFields?.estimate?.capturedAtMs !== target.platformFields?.estimate?.capturedAtMs) {
            void synchronizeParcelCloudRecords().catch(() => undefined);
          }
        }
        return result.tracks;
      });
      if (tracks && !controller.signal.aborted) setJdOrderDetail({ scope: orderScope, tracks });
    })().catch(() => {
      if (!controller.signal.aborted) writeDiagnostic("detail.jd_order.unavailable", { result: "unavailable" }, "warning");
    });
    return () => controller.abort();
  }, [orderScope, jdPull, jdAccount]);
  // Projecting an order or completing a parcel changes the JD request without restarting cloud hydration.
  const previousJdPull = useRef(0);
  useEffect(() => {
    if (!jdScope) return;
    const controller = new AbortController();
    const force = previousJdPull.current !== jdPull;
    previousJdPull.current = jdPull;
    const current = () => {
      if (controller.signal.aborted) return false;
      if (!props.persistedShipment) return true;
      const matches = visibleShipments(readOwnerState()).filter(row => displayWaybill(row) === waybill);
      const row = matches[0];
      return matches.length === 1 && shipmentLifecycleKey(row) === cloudLifecycle &&
        row.timeline.semantic === shipment.timeline.semantic && row.forcedCompletedAtMs === shipment.forcedCompletedAtMs;
    };
    const render = ({ signCode, productName }: JdExpressEnhancement) => setJdDetail({
      scope: jdScope, signCode, productName, photo: loadCachedJdSignPhoto(shipment),
    });
    const load = async () => {
      const cached = readCachedJdEnhancement(shipment);
      if (cached && current()) render(cached);
      await refreshInFlightRef.current;
      if (!current()) return;
      const result = await refreshJdEnhancement(shipment, controller.signal, force, current);
      if (result && current()) {
        animateSmooth(0.25, () => render(result));
        if (result.productName && result.productName !== cached?.productName && props.persistedShipment) {
          void synchronizeParcelCloudRecords().catch(() => undefined);
        }
      }
    };
    void load().catch(() => undefined);
    return () => controller.abort();
  }, [jdScope, jdPull, jdAccount, props.persistedShipment]);
  const note = shipment.note?.trim() ? formatCjkSpacing(shipment.note.trim()) : undefined;
  const showParcelInfo = Boolean(platformFields.estimate || platformFields.title || note);
  const productNameMenu = props.persistedShipment ? {
    menuItems: <Button title="编辑商品名" action={() => void editProductName()} />,
  } : undefined;
  const pickup = parcelActivityContent(shipment);
  const inspectDetailPhoto = (kind: "product" | "sign", preview: UIImage) => {
    const shown = kind === "product" ? preview : pddPreview
      ? currentSignImage() ? pddPreview.fullSize() : null
      : loadCachedJdSignPhoto(shipment, true);
    if (shown) void Navigation.present({
      element: <DetailPhoto image={shown} />,
      modalPresentationStyle: "fullScreen",
    });
  };
  useEffect(() => {
    if (!cloudCredential || cloudCredential.rejected || !cloudWaybill) return;
    if (initialCloudMetadata || restoredPddLink) {
      rememberWarmDetailEntry({
        shipmentId: shipment.identity.id,
        cloudWaybill,
        cloudLifecycle,
        credential: cloudCredential,
        metadata: initialCloudMetadata,
        pddLink: restoredPddLink,
        atMs: Date.now(),
      });
    }
  }, [cloudCredential, cloudLifecycle, cloudWaybill, initialCloudMetadata, restoredPddLink, shipment.identity.id]);

  function readOwnerState(): AppState {
    return readAppStateSnapshot().state;
  }

  function ownsCloudWaybill(rows: readonly Shipment[] = visibleShipments(readOwnerState())): boolean {
    const matches = rows.filter(item =>
      !unprojectedAccountOrder(item) && normalizeWaybill(displayWaybill(item)) === cloudWaybill);
    return matches.length === 1 && shipmentLifecycleKey(matches[0]) === cloudLifecycle;
  }

  function clearCloudMetadata() {
    pendingWhileScrolling.current.cloud = undefined;
    if (typeof warmDetailCloudCache !== "undefined") warmDetailCloudCache.delete(shipment.identity.id);
    setCloud({ scope: cloudScope });
  }

  async function refreshCloudMetadata(): Promise<void> {
    if (!cloudCredential) return;
    cloudAbortRef.current?.abort();
    const controller = new AbortController();
    cloudAbortRef.current = controller;
    const requestedAt = Date.now();
    const currentCredential = () => !controller.signal.aborted && gatewayCredentialGeneration() === cloudGeneration;
    try {
      if (!ownsCloudWaybill()) { clearCloudMetadata(); return; }
      const fetched = await readCloudParcelMetadata(cloudWaybill, controller.signal);
      if (!currentCredential()) return;
      if (!ownsCloudWaybill()) { clearCloudMetadata(); return; }
      const fallbackLink = cloudDetails?.pddLink ?? restoredPddLink;
      const details = fetched?.pddLink || !fallbackLink ? fetched : { ...(fetched ?? {}), pddLink: fallbackLink };
      showCloud({ scope: cloudScope, details });
      if (typeof rememberWarmDetailEntry === "function") {
        if (details?.metadata || details?.pddLink) {
          rememberWarmDetailEntry({
            shipmentId: shipment.identity.id,
            cloudWaybill,
            cloudLifecycle,
            credential: cloudCredential,
            metadata: details.metadata,
            pddLink: details.pddLink,
            atMs: Date.now(),
          });
        } else if (typeof warmDetailCloudCache !== "undefined") {
          warmDetailCloudCache.delete(shipment.identity.id);
        }
      }
      if (details?.pddLink && !pddOrigin) {
        try {
          const next = saveCloudPddParcelSource(shipment, details.pddLink, currentCredential);
          const adopted = next?.shipments.find(row => row.identity.id === shipment.identity.id);
          if (next && adopted) {
            showShipment(adopted);
            props.onStateChange?.(next, adopted);
          }
        } catch (error) {
          writeDiagnostic("detail.pdd_source.save_failed", diagnosticErrorDetails(error), "warning");
        }
      }
      recordCloudParcelMetadata(cloudCredential.scope, cloudParcel, requestedAt, cloudParcelMetadataForCache(shipment, details?.metadata),
        () => currentCredential() && ownsCloudWaybill());
    } catch (error) {
      if (!currentCredential()) return;
      if (error instanceof GatewayError &&
          (error.status === 403 || (error.status === 401 && error.gatewayCode !== "expired_request"))) {
        recordCloudParcelMetadata(cloudCredential.scope, cloudParcel, requestedAt, "denied", currentCredential);
        clearCloudMetadata();
        return;
      }
      let metadata: CloudParcelDetails["metadata"];
      let pddLink: CloudParcelDetails["pddLink"];
      try {
        if (ownsCloudWaybill()) {
          metadata = cloudParcelMetadataForCache(shipment, cloudDetails?.metadata);
          pddLink = cloudDetails?.pddLink ?? restoredPddLink;
        }
      } catch { /* An unreadable owner cannot display cloud metadata. */ }
      showCloud({
        scope: cloudScope,
        details: metadata || pddLink
          ? { ...(metadata ? { metadata } : {}), ...(pddLink ? { pddLink } : {}) }
          : undefined,
      });
    }
  }

  useEffect(() => {
    showShipment(props.shipment);
  }, [props.shipment.identity.id, props.shipment.updatedAtMs]);

  useEffect(() => {
    // 卸载时的取消无条件注册：不自动刷新的进入方式下，用户下拉刷新后退出页面，请求也要跟着作废，
    // 否则完成后还会改页面状态、弹提示（2026-09-06 静态审查发现）。
    if (props.refreshOnAppear) {
      if (props.refreshOnAppear === "manual_submit") {
        setLoadingManualDetail(true);
      }
      void refresh(false);
    }
    return () => {
      refreshGenerationRef.current += 1;
      pendingWhileScrolling.current = { moving: false };
      refreshAbortRef.current?.abort();
      refreshAbortRef.current = null;
      refreshInFlightRef.current = null;
      productImageRequestRef.current = null;
      pullInFlightRef.current = null;
      joinedJdPullRef.current = false;
      detailEntryRef.current = undefined;
    };
  }, [props.shipment.identity.id]);

  const imageScope = JSON.stringify([cloudLifecycle, waybill, cloudScope]);
  const [imageDownloadScope, setImageDownloadScope] = useState("");
  const pendingProjection = useRef<{ lifecycle: string; original: string; resolved?: string } | null>(null);
  useEffect(() => {
    if (!detailPostPaintReady || !props.persistedShipment) {
      pendingProjection.current = null;
      return;
    }
    if (unprojectedAccountOrder(shipment)) {
      pendingProjection.current = { lifecycle: cloudLifecycle, original: imageScope };
      return;
    }
    const pending = pendingProjection.current;
    if (!pending || pending.lifecycle !== cloudLifecycle) return;
    // Projection preserves the page and its opening task. Only the new waybill needs hydration.
    if (!pending.resolved) {
      pending.resolved = imageScope;
      if (cloudCredential && !cloudCredential.rejected) void refreshCloudMetadata();
    }
    if (pending.resolved !== imageScope || imageDownloadScope === imageScope) pendingProjection.current = null;
    else if (imageDownloadScope === pending.original) {
      pendingProjection.current = null;
      setImageDownloadScope(imageScope);
    }
  }, [detailPostPaintReady, props.persistedShipment, cloudLifecycle, imageScope, imageDownloadScope]);
  useEffect(() => {
    if (detailPostPaintReady) return;
    const hydrateTimer = setTimeout(() => {
      setDetailPostPaintReady(true);
    }, 0);
    return () => clearTimeout(hydrateTimer);
  }, [detailPostPaintReady, props.shipment.identity.id]);
  useEffect(() => {
    const controller = new AbortController();
    void finishDetailOpening(controller.signal);
    return () => { controller.abort(); cloudAbortRef.current?.abort(); };
  }, [detailPostPaintReady, props.shipment.identity.id, cloudLifecycle, props.persistedShipment]);

  function refresh(forceManualRefresh = false): Promise<Shipment | undefined> {
    if (forceManualRefresh && pullInFlightRef.current) return pullInFlightRef.current;
    if (refreshInFlightRef.current) {
      if (!forceManualRefresh) return refreshInFlightRef.current;
      // Only an actual capture can consume this gesture; an entry query may still be refused by automatic gates.
      if (hasActiveAccountOrderProjection(props.shipment.identity.id)) {
        joinedJdPullRef.current = true;
        return refreshInFlightRef.current;
      }
      const generation = refreshGenerationRef.current;
      // A pull waits for this page's entry request, then starts the distinct history operation once.
      const pending = refreshInFlightRef.current.then(() => {
        if (generation !== refreshGenerationRef.current) return;
        pullInFlightRef.current = null;
        return refresh(true);
      });
      pullInFlightRef.current = pending;
      return pending;
    }
    const generation = refreshGenerationRef.current + 1;
    joinedJdPullRef.current = false;
    refreshGenerationRef.current = generation;
    refreshAbortRef.current?.abort();
    productImageRequestRef.current = null;
    const controller = new AbortController();
    refreshAbortRef.current = controller;
    const task = (async () => {
      setNotice("");
      try {
        // Aborting the optional request releases its lease synchronously.
        if (controller.signal.aborted || generation !== refreshGenerationRef.current) return;
        const result = props.refreshOnAppear === "manual_submit" &&
            props.manualPreview?.roundComplete === false &&
            !forceManualRefresh
          ? await continueManualShipmentPreview(props.manualPreview, {
              signal: controller.signal,
              onPreview: (preview) => {
                if (controller.signal.aborted || generation !== refreshGenerationRef.current) return;
                showShipment(preview);
                setLoadingManualDetail(manualPreviewNeedsDetailRefresh(preview));
              },
            })
          : await refreshShipmentById(props.shipment.identity.id, {
            requestProductImage: false,
            forceAccountOrderProjection:
              forceManualRefresh || props.refreshOnAppear === "identity_projection",
            forceManualRefresh,
            includeKdniaoFallback:
              forceManualRefresh ||
              props.refreshOnAppear === "manual_submit" ||
              props.refreshOnAppear === "identity_projection" ||
              props.refreshOnAppear === "detail_open",
            trigger: forceManualRefresh
              ? "detail_pull"
              : props.refreshOnAppear || "product_image",
            signal: controller.signal,
            detailEntry: detailEntryRef.current,
          });
        if (generation !== refreshGenerationRef.current) return;
        if (result.detailEntry) detailEntryRef.current = result.detailEntry;
        showShipment(result.shipment);
        props.onStateChange?.(result.state, result.shipment);
        const hasUsableDetail = selectShipmentDetailTimeline(
          result.shipment,
        ).tracks.some(
          (track) =>
            Boolean(track.detail.trim()) &&
            !isProviderErrorDetail(track.detail),
        );
        if ((forceManualRefresh || joinedJdPullRef.current) && result.expressToastRemainingMs) {
          setNotice(jdRiskControlRetryText(result.expressToastRemainingMs));
        } else if (result.expressToast) {
          // Unified express toast (AGENTS §11): a typed key rendered from the shared copy table,
          // e.g. JD risk control; provider free-text feedback still never reaches the page.
          setNotice(EXPRESS_TOAST_COPY[result.expressToast]);
        } else if (props.refreshOnAppear === "manual_submit") {
          setNotice(manualDetailRefreshToast(
            result.refreshed,
            hasUsableDetail,
          ));
        } else if (forceManualRefresh) {
          // A failed pull stays silent while a cached timeline is on screen (user default #10, audit
          // R3, 2026-09-25; the shared toast table's DETAIL_REFRESH_FAILED row).
          if (result.querySucceeded !== false) {
            setNotice(detailPullToast(result.refreshed, hasUsableDetail));
          } else if (!hasUsableDetail) {
            setNotice(EXPRESS_TOAST_COPY.detailRefreshFailed);
          }
        }
        return result.shipment;
      } catch (error) {
        if (generation === refreshGenerationRef.current) {
          const errorDetails = diagnosticErrorDetails(error);
          if (errorDetails.errorCategory === "removed") return;
          writeDiagnostic("detail.refresh.ui_failed", {
            trigger: forceManualRefresh
              ? "detail_pull"
              : props.refreshOnAppear || "product_image",
            ...errorDetails,
          }, "warning");
          if (props.shipment.identity.manuallyAdded && needsManualPhoneTail(error)) {
            setNotice(EXPRESS_TOAST_COPY.manualPhoneTailRequired);
          } else if (!displayTracks.length) {
            setNotice(EXPRESS_TOAST_COPY.detailRefreshFailed);
          }
          if (forceManualRefresh || joinedJdPullRef.current) return shipment;
        }
      } finally {
        if (
          generation === refreshGenerationRef.current &&
          !forceManualRefresh &&
          props.refreshOnAppear === "manual_submit"
        ) {
          setLoadingManualDetail(false);
        }
      }
    })();
    refreshInFlightRef.current = task;
    if (forceManualRefresh) pullInFlightRef.current = task;
    void task.then(current => {
      if (refreshInFlightRef.current === task) refreshInFlightRef.current = null;
      if (refreshAbortRef.current === controller) refreshAbortRef.current = null;
      if (pullInFlightRef.current === task) pullInFlightRef.current = null;
      if (!current || !(forceManualRefresh || joinedJdPullRef.current) || syncedInternational ||
          generation !== refreshGenerationRef.current || shipmentLifecycleKey(current) !== cloudLifecycle) return;
      if (props.persistedShipment && unprojectedAccountOrder(current)) setJdPull(n => n + 1);
      if (props.persistedShipment) void refreshPullFields(current, generation, controller);
      else if (imageDownloadScope === imageScope) void refreshProductImage(current, generation);
    });
    return task;
  }

  // Metadata must not keep the history operation open or consume the next gesture.
  async function refreshPullFields(current: Shipment, generation: number, controller: AbortController) {
    const active = () => !controller.signal.aborted && generation === refreshGenerationRef.current;
    refreshAbortRef.current = controller;
    try {
      const fields = await refreshParcelDetailFields(current, active, readOwnerState, controller.signal, true);
      if (fields && active()) {
        current = fields.shipment;
        showShipment(current);
        props.onStateChange?.(fields.state, current);
        if (typeof synchronizeParcelCloudRecords === "function") void synchronizeParcelCloudRecords().catch(() => undefined);
      }
      if (active() && isJdExpressParcel(current)) setJdPull(n => n + 1);
    } catch (error) {
      if (active()) writeDiagnostic("platform.parcel_detail.unavailable", diagnosticErrorDetails(error), "warning");
    } finally {
      if (refreshAbortRef.current === controller) refreshAbortRef.current = null;
    }
    if (active()) await refreshProductImage(current, generation, true);
  }

  function refreshProductImage(current: Shipment, generation: number, userPull = false): Promise<void> {
    if (productImageRequestRef.current) return productImageRequestRef.current;
    const controller = new AbortController();
    const task = Promise.resolve().then(async () => {
      if (controller.signal.aborted || generation !== refreshGenerationRef.current ||
          !shouldRequestDetailProductImage(current, () => readOwnerState().bindings, userPull)) return;
      refreshAbortRef.current = controller;
      const result = await refreshShipmentById(current.identity.id, {
        trigger: "product_image", requestProductImage: true, signal: controller.signal,
        revalidateProductImage: userPull,
      });
      if (controller.signal.aborted || generation !== refreshGenerationRef.current) return;
      showShipment(result.shipment);
      props.onStateChange?.(result.state, result.shipment);
    }).catch(error => {
      if (!controller.signal.aborted && generation === refreshGenerationRef.current) {
        writeDiagnostic("detail.image.failed", diagnosticErrorDetails(error), "warning");
      }
    }).finally(() => {
      if (productImageRequestRef.current === task) productImageRequestRef.current = null;
      if (refreshAbortRef.current === controller) refreshAbortRef.current = null;
    });
    productImageRequestRef.current = task;
    return task;
  }

  async function finishDetailOpening(signal: AbortSignal) {
    if (typeof detailPostPaintReady === "boolean" && !detailPostPaintReady) return;
    // R5-NEW-11 ⑤: a Watch parcel's cloud metadata (product name, thumbnail) starts with the page, beside its Watch
    // page read (up to 20 s on a weak network) instead of after it; its waybill and lifecycle do not change with it.
    const watchCloud = syncedInternational ? refreshCloudMetadata() : undefined;
    const refreshed = await refreshInFlightRef.current;
    if (signal.aborted) return;
    if (refreshed && shipmentLifecycleKey(refreshed) !== cloudLifecycle) return;
    const target = refreshed ?? shipment;
    // Shopping-platform fields belong to domestic parcels; a Watch parcel reads only the cloud metadata.
    const fields = props.persistedShipment && !syncedInternational && needsParcelDetailFields(target, true)
      ? refreshParcelDetailFields(target, () => !signal.aborted, readOwnerState, signal).catch(() => undefined)
      : undefined;
    const [result] = await Promise.all([fields, watchCloud ?? refreshCloudMetadata()]);
    if (signal.aborted) return;
    if (result) {
      animateSmooth(0.25, () => showShipment(result.shipment));
      if (typeof synchronizeParcelCloudRecords === "function") {
        void synchronizeParcelCloudRecords().catch(() => undefined);
      }
      props.onStateChange?.(result.state, result.shipment);
    }
    const pulled = await (pullInFlightRef.current ?? refreshInFlightRef.current);
    if (signal.aborted) return;
    setImageDownloadScope(imageScope);
    await refreshProductImage(pulled ?? result?.shipment ?? target, refreshGenerationRef.current);
  }

  async function copyWaybill() {
    if (!waybill.trim()) return;
    const result = await copyText(waybill);
    setNotice(
      result === "copied"
        ? EXPRESS_TOAST_COPY.waybillCopied
        : EXPRESS_TOAST_COPY.copyFailed,
    );
  }

  /** 官方电话：交给系统拨号，打不开就按统一表提示（三端同一条，AGENTS §11）。 */
  async function dialPhone(phone: string) {
    let opened = false;
    try {
      opened = await Safari.openURL(`tel:${phone}`);
    } catch {
      opened = false;
    }
    if (!opened) setNotice(EXPRESS_TOAST_COPY.dialUnavailable);
  }

  async function dial() {
    await dialPhone(hotline);
  }

  async function openExternalApp(part?: PddParcelPart) {
    if (externalAppAbortRef.current || (!part && !externalAppName)) return;
    const controller = new AbortController();
    externalAppAbortRef.current = controller;
    setOpeningExternalApp(true);
    const showOpenFailure = (name = part ? "拼多多" : externalAppName) => setNotice(`无法打开${name}，请稍后重试`);
    function currentPddParcel() {
      if (controller.signal.aborted) return;
      const current = readOwnerState().shipments.find((row) => row.identity.id === shipment.identity.id);
      if (!current || !samePlatformTarget(shipment, current) ||
          current.pddImport?.ownerKey !== shipment.pddImport?.ownerKey ||
          current.pddImport?.orderId !== shipment.pddImport?.orderId) return;
      if (part) return current.pddImport?.details?.association === shipment.pddImport?.details?.association &&
        pddParcelDetails(current)?.parts?.some(row =>
          row.waybill === part.waybill && row.shippingId === part.shippingId) ? current : undefined;
      if (current.pddImport?.shippingId !== shipment.pddImport?.shippingId) return;
      const localURL = pddParcelAppURL(current.pddImport, normalizeWaybill(displayWaybill(current)));
      const currentURL = localURL || (gatewayCredentialGeneration() === cloudGeneration && ownsCloudWaybill()
        ? cloudPddParcelAppURL(current, cloudDetails?.pddLink) : "");
      return currentURL === pddExternalAppURL ? current : undefined;
    }
    try {
      const sfBinding = externalAppName === "顺丰" ? readOwnerState().bindings.find((binding) =>
        binding.source === shipment.identity.bindingSource && binding.phone === shipment.accountRecord?.phone) : undefined;
      let directURL = "";
      let directKind = "kuaidi100";
      if (part || externalAppName === "拼多多") {
        const current = currentPddParcel();
        if (!current || (!part && !pddExternalAppURL && !hasPddParcelSource(current))) {
          setNotice("快递信息已更新，请重新打开详情");
          return;
        }
        const targetURL = part ? pddParcelNativeAppURL(part.shippingId || "", part.waybill) : pddExternalAppURL;
        if (!targetURL) {
          if (!part && platformSession("pinduoduo")) {
            setNotice("暂无拼多多订单链接");
            return;
          }
          directURL = kuaidi100MiniProgramURL(part?.waybill ?? displayWaybill(current));
          if (!directURL) {
            setNotice("暂无可用的运单号");
            return;
          }
        } else {
          directKind = "pinduoduo";
          directURL = targetURL;
        }
      } else if (externalAppName === "快递 100") {
        const currentState = readOwnerState();
        const current = currentState.shipments.find((item) => item.identity.id === shipment.identity.id);
        directURL = shipment.identity.manuallyAdded
          ? current?.identity.manuallyAdded ? kuaidi100MiniProgramURL(displayWaybill(current)) : ""
          : accountKuaidi100URL(shipment, current, accountBindingRef.current,
            currentState.bindings.find((binding) => binding.source === current?.identity.bindingSource &&
              binding.phone === current?.accountRecord?.phone));
        if (!props.persistedShipment || !current || !directURL ||
          normalizeWaybill(displayWaybill(current)) !== normalizeWaybill(displayWaybill(shipment))) {
          setNotice("快递信息已更新，请重新打开详情");
          return;
        }
      }
      let canRetryJd = () => true;
      const targets = [...(directURL
        ? [{ kind: directKind, url: directURL }]
        : await fetchAccountExternalAppRoutes(shipment, controller.signal, accountBindingRef.current, readOwnerState, () => {
          if (!props.persistedShipment || !cloudCredential || gatewayCredentialGeneration() !== cloudGeneration) return "";
          const current = readOwnerState();
          return ownsCloudWaybill(visibleShipments(current)) ? readCachedParcelCloudJdOrder(cloudCredential.scope, shipment, current) : "";
        }, current => { canRetryJd = current; }))];
      if (controller.signal.aborted) return;
      if (!targets.length) {
        setNotice(`来源暂未提供可用的${externalAppName}应用链接`);
        return;
      }
      for (const [index, target] of targets.entries()) {
        if (controller.signal.aborted) return;
        if (index > 0 && target.kind === "jd" && !canRetryJd()) {
          setNotice("快递信息已更新，请重新打开详情");
          return;
        }
        let opened = false;
        let result = "no_handler";
        try {
          opened = await Safari.openURL(target.url);
          result = opened ? "opened" : "no_handler";
        } catch {
          result = "open_failed";
        }
        writeDiagnostic("detail.external.open", {
          stage: target.kind, attempted: index + 1, result,
          waybillTail: waybillSuffix(part?.waybill ?? displayWaybill(shipment)),
          carrierCode: part ? undefined : shipment.identity.courierCode,
          sourceProvider: part ? "pinduoduo" : shipment.identity.sourceProvider,
        }, opened ? "info" : "warning");
        if (opened || controller.signal.aborted) return;
        if (target.kind === "pinduoduo") {
          if (result !== "no_handler") {
            showOpenFailure("拼多多");
            return;
          }
          const session = platformSession("pinduoduo");
          if (session) {
            // The in-script fallback validates the waybill even when the app opens by order.
            const webURL = !part && localPddAppURL && shipment.pddImport?.shippingId
              ? pddParcelNativeAppURL(shipment.pddImport.shippingId, normalizeWaybill(displayWaybill(shipment)))
              : target.url;
            if (await presentPddParcelH5(webURL, session, () => !!currentPddParcel(), controller.signal)) return;
          }
          if (controller.signal.aborted) return;
          const current = currentPddParcel();
          if (!current) {
            setNotice("快递信息已更新，请重新打开详情");
            return;
          }
          if (platformSession("pinduoduo")) {
            setNotice("无法打开拼多多订单，请稍后重试");
            return;
          }
          const fallbackURL = kuaidi100MiniProgramURL(part?.waybill ?? displayWaybill(current));
          if (fallbackURL) targets.push({ kind: "kuaidi100", url: fallbackURL });
        }
        if (target.kind === "sf" && result === "open_failed") {
          showOpenFailure("顺丰");
          return;
        }
      }
      if (externalAppName === "顺丰" && sfBinding && targets.every((target) => target.kind === "sf")) {
        const currentState = readOwnerState();
        const current = currentState.shipments.find((item) => item.identity.id === shipment.identity.id);
        const currentBinding = currentState.bindings.find((binding) =>
          binding.source === sfBinding.source && binding.phone === sfBinding.phone);
        const fallbackURL = shunfengKuaidi100FallbackURL(shipment, current);
        if (!fallbackURL || currentBinding?.boundAtMs !== sfBinding.boundAtMs ||
          !current || accountExternalAppName(current) !== "顺丰") {
          setNotice("快递信息已更新，请重新打开详情");
          return;
        }
        if (controller.signal.aborted) return;
        let opened = false;
        let result = "no_handler";
        try {
          opened = await Safari.openURL(fallbackURL);
          result = opened ? "opened" : "no_handler";
        } catch {
          result = "open_failed";
        }
        writeDiagnostic("detail.external.open", {
          stage: "kuaidi100", attempted: targets.length + 1, result,
          waybillTail: waybillSuffix(displayWaybill(current)),
          carrierCode: current.identity.courierCode,
          sourceProvider: current.identity.sourceProvider,
        }, opened ? "info" : "warning");
        if (!opened && !controller.signal.aborted)
          setNotice("无法打开快递 100 小程序，请稍后重试");
        return;
      }
      setNotice(externalAppName === "菜鸟"
        ? "打开失败，请确认已安装菜鸟、淘宝或支付宝"
        : targets.some((target) => target.kind === "kuaidi100")
        ? "无法打开快递 100 小程序，请稍后重试"
        : `无法打开${externalAppName}，请确认已安装该应用`);
    } catch {
      if (!controller.signal.aborted) showOpenFailure();
    } finally {
      if (externalAppAbortRef.current === controller) {
        externalAppAbortRef.current = null;
        setOpeningExternalApp(false);
      }
    }
  }

  return (
    <EnvironmentValuesReader keys={["dynamicTypeSize"]}>
      {({ dynamicTypeSize }) => renderDetail(dynamicTypeSize?.startsWith("accessibility") === true)}
    </EnvironmentValuesReader>
  );

  function renderDetail(stacked: boolean) {
    return <List
      navigationTitle="物流详情"
      navigationBarTitleDisplayMode="inline"
      toolbar={externalAppName ? {
        topBarTrailing: (
          <Button
            title={openingExternalApp ? "正在打开…" : "在外部 App 中打开"}
            systemImage="arrow.up.forward.app"
            disabled={openingExternalApp}
            action={openExternalApp}
          />
        ),
      } : undefined}
      refreshable={async () => { await Promise.all([refresh(true), refreshCloudMetadata()]); }}
      onScrollPhaseChange={Number.parseInt(Device.systemVersion, 10) >= 18 ? onScrollPhaseChange : undefined}
      toast={transientToast(notice, setNotice)}
    >
      <Section>
        <HStack spacing={14} padding={{ vertical: 12 }} listRowSeparator="hidden">
          <ProductThumbnail
            shipment={shipment}
            cacheKey={sourceProductImageCacheKey(shipment)}
            courierCode={shipment.identity.courierCode}
            companyName={shipment.identity.companyName}
            accountOrder={Boolean(
              unprojectedAccountOrder(shipment),
            )}
            size={72}
            deferDiskDecode={true}
            postPaintReady={detailPostPaintReady}
            allowDownload={detailPostPaintReady}
            imageDiagnostics={imageDiagnostics}
            onCainiaoPlaceholder={props.persistedShipment ? signal => {
              void repairCainiaoImage(shipment, signal).then(result => {
                if (!result || signal.aborted) return;
                showShipment(result.shipment);
                props.onStateChange?.(result.state, result.shipment);
              }).catch(() => writeDiagnostic("platform.parcel_detail.unavailable", { sourceProvider: "cainiao" }, "warning"));
            } : undefined}
            imageURL={shipment.identity.productImageURL}
            cloudImage={cloudImageProp}
            signPhoto={pddPreview?.thumbnail ?? jdSignPhoto}
            signCodeImage={!!pddPreview}
            interactiveToggle={true}
            onInspectPhoto={inspectDetailPhoto}
          />
          <VStack alignment="leading" spacing={4} frame={{ maxWidth: "infinity" }}>
            <HStack alignment="center" spacing={6} contentShape="rect"
              onTapGesture={props.persistedShipment ? () => void editNote() : undefined}
              contextMenu={productNameMenu}>
              <Text
                font="body"
                fontWeight="bold"
                foregroundStyle={statusColor}
                lineLimit={1}
              >
                {formatCjkSpacing(statusText)}
              </Text>
              {shipment.identity.sender === true ? (
                <SenderBadge semantic={presentationStatus.semantic} label={presentationStatus.text} displayed={statusText} />
              ) : null}
            </HStack>
            {phoneTail ? (
              <HStack spacing={0}>
                <Text font="subheadline">手机尾号：</Text>
                <Text font="subheadline" monospacedDigit>{phoneTail}</Text>
              </HStack>
            ) : null}
            {stacked ? (
              <VStack alignment="leading" spacing={2}>
                <Text font="subheadline">{carrierDisplayName(shipment.identity.companyName)}</Text>
                <Text font="subheadline" monospacedDigit fixedSize={{ horizontal: false, vertical: true }}
                  contentShape="rect" onTapGesture={copyWaybill}>
                  {waybill}
                </Text>
              </VStack>
            ) : (
              <HStack
                alignment="center"
                spacing={0}
                frame={{ maxWidth: "infinity", alignment: "leading" }}
              >
                <Text font="subheadline">{carrierDisplayName(shipment.identity.companyName)}：</Text>
                <Text font="subheadline" monospacedDigit lineLimit={1} minScaleFactor={0.65}
                  allowsTightening={true} layoutPriority={1} contentShape="rect"
                  onTapGesture={copyWaybill}>
                  {waybill}
                </Text>
              </HStack>
            )}
            {hotline ? (
              <HStack spacing={0}>
                <Text font="subheadline">官方电话：</Text>
                <Button buttonStyle="plain" action={dial}>
                  <Text font="subheadline" foregroundStyle="systemBlue" monospacedDigit>
                    {hotline}
                  </Text>
                </Button>
                <Spacer />
              </HStack>
            ) : null}
          </VStack>
          <Spacer />
        </HStack>
      </Section>

      {showParcelInfo ? (
        <Section>
          <VStack alignment="leading" spacing={4} padding={{ vertical: 8 }}
            frame={{ maxWidth: "infinity", alignment: "leading" }} contentShape="rect"
            onTapGesture={props.persistedShipment ? () => void editNote() : undefined}
            contextMenu={productNameMenu}>
            {platformFields.estimate ? (
              <Text font="subheadline" lineSpacing={3} fontWeight="medium" foregroundStyle={statusTextTint("TRANSIT")}>{platformFields.estimate}</Text>
            ) : null}
            {platformFields.title ? (
              <Text font="subheadline" lineSpacing={3} fixedSize={{ horizontal: false, vertical: true }}>
                {platformFields.title}
              </Text>
            ) : null}
            {note ? (
              <Text font="subheadline" lineSpacing={3} foregroundStyle="secondaryLabel"
                fixedSize={{ horizontal: false, vertical: true }}>{note}</Text>
            ) : null}
          </VStack>
        </Section>
      ) : null}

      {pickup || signCode ? (
        <Section>
          <VStack alignment="leading" spacing={4} padding={{ vertical: 8 }}
            frame={{ maxWidth: "infinity", alignment: "leading" }} contentShape="rect"
            onTapGesture={() => {
              const targetCode = pickup ? pickup.code : signCode;
              if (!targetCode.trim()) return;
              void copyText(targetCode).then((result) => {
                setNotice(result === "copied"
                  ? (pickup ? EXPRESS_TOAST_COPY.pickupCodeCopied : "已复制签收码")
                  : EXPRESS_TOAST_COPY.copyFailed);
              });
            }}>
            {pickup ? (
              <HStack alignment="firstTextBaseline" spacing={6}>
                <Text font="subheadline" fontWeight="regular" foregroundStyle="secondaryLabel"
                  fixedSize={{ horizontal: true, vertical: false }}>取件码</Text>
                <Text font="body" fontWeight="semibold" foregroundStyle="label" monospacedDigit
                  fixedSize={{ horizontal: false, vertical: true }}>{pickup.code}</Text>
              </HStack>
            ) : null}
            {signCode ? (
              <HStack alignment="firstTextBaseline" spacing={6} contentShape="rect"
                onTapGesture={() => {
                  void copyText(signCode).then((result) => {
                    setNotice(result === "copied" ? "已复制签收码" : EXPRESS_TOAST_COPY.copyFailed);
                  });
                }}>
                <Text font="subheadline" fontWeight="regular" foregroundStyle="secondaryLabel"
                  fixedSize={{ horizontal: true, vertical: false }}>签收码</Text>
                <Text font="body" fontWeight="semibold" foregroundStyle="label" monospacedDigit
                  fixedSize={{ horizontal: false, vertical: true }}>{signCode}</Text>
              </HStack>
            ) : null}
            {pickup?.location ? (
              <HStack alignment="firstTextBaseline" spacing={4}>
                <Image systemName="house.fill" font="footnote" imageScale="small"
                  foregroundStyle="secondaryLabel" accessibilityHidden />
                <Text font="footnote" lineSpacing={3} foregroundStyle="secondaryLabel"
                  fixedSize={{ horizontal: false, vertical: true }}>{formatCjkSpacing(pickup.location)}</Text>
              </HStack>
            ) : null}
          </VStack>
        </Section>
      ) : null}

      {pddDetails?.parts?.length ? (
        <Section title="同单包裹">
          {pddDetails.parts.map(part => (
            <Button key={part.waybill} buttonStyle="plain" disabled={openingExternalApp}
              action={() => void openExternalApp(part)}>
              <HStack spacing={10} padding={{ vertical: 5 }} contentShape="rect">
                {part.imageUrl ? (
                  <Image imageUrl={part.imageUrl} resizable scaleToFit frame={{ width: 48, height: 48 }}
                    clipShape={iconTileShape(48)} accessibilityHidden />
                ) : null}
                <VStack alignment="leading" spacing={4} frame={{ maxWidth: "infinity", alignment: "leading" }}>
                  <Text font="subheadline" fontWeight="medium" monospacedDigit fixedSize={{ horizontal: false, vertical: true }}>
                    {formatCjkSpacing(`${part.carrierName || "快递"} ${part.waybill}`)}
                  </Text>
                  {part.status || part.estimate ? (
                    <Text font="subheadline" fixedSize={{ horizontal: false, vertical: true }}>
                      {formatCjkSpacing([part.status, part.estimate].filter(Boolean).join(" · "))}
                    </Text>
                  ) : null}
                  {part.summary ? (
                    <Text font="footnote" foregroundStyle="secondaryLabel" fixedSize={{ horizontal: false, vertical: true }}>
                      {formatCjkSpacing(part.summary)}
                    </Text>
                  ) : null}
                </VStack>
                <Image systemName="chevron.right" font="footnote" foregroundStyle="tertiaryLabel" accessibilityHidden />
              </HStack>
            </Button>
          ))}
        </Section>
      ) : null}

      <Section
        header={
          <HStack spacing={6}>
            {detailSourceIcon ? (
              <Image image={detailSourceIcon}
                resizable scaleToFit frame={{ width: 16, height: 16 }} clipShape={iconTileShape(16)} />
            ) : null}
            <HStack spacing={0}>
              <Text>{detailSource ? "物流信息来自" : "物流信息"}</Text>
              {detailSource ? <Text fontWeight="bold">{detailSource[0]}</Text> : null}
            </HStack>
          </HStack>
        }
        footer={(
          <Text
            font={12}
            foregroundStyle="tertiaryLabel"
            frame={{ maxWidth: "infinity", alignment: "center" }}
          >
            {loadingManualDetail
              ? "完整轨迹加载中"
              : "轨迹不完整时，可尝试下拉刷新。"}
          </Text>
        )}
      >
        {displayTracks.length ? (
          <ForEach data={observableTracks} builder={({ track, time }, index) => (
              <HStack
                alignment="top"
                spacing={11}
                padding={{ vertical: 5 }}
              >
                {!stacked ? (
                  <VStack
                    alignment="trailing"
                    spacing={2}
                    layoutPriority={1}
                  >
                    <Text font={14} fontWeight="medium" monospacedDigit lineLimit={1}
                      frame={{ width: 40, alignment: "leading" }}>
                      {time.time || "--:--"}
                    </Text>
                    {time.date ? (
                      <Text font={11} foregroundStyle="tertiaryLabel" monospacedDigit>
                        {time.date}
                      </Text>
                    ) : null}
                  </VStack>
                ) : null}
                <Image
                  systemName={index === 0 ? "circle.fill" : "circle"}
                  font={10}
                  foregroundStyle={
                    index === 0
                      ? statusColor
                      : "tertiaryLabel"
                  }
                  contentTransition="symbolEffectReplace"
                  frame={{ width: 12 }}
                />
                <VStack alignment="leading" spacing={4}>
                  {stacked ? (
                    <Text font="footnote" foregroundStyle="secondaryLabel" monospacedDigit>
                      {[time.date, time.time || "--:--"].filter(Boolean).join(" ")}
                    </Text>
                  ) : null}
                  <Text
                    font="subheadline"
                    lineSpacing={3}
                    foregroundStyle={index === 0 ? "label" : "secondaryLabel"}
                    frame={{ maxWidth: "infinity", alignment: "leading" }}
                    styledText={trackPhoneText(formatCjkSpacing(trackDisplayDetail(detailTimeline.provider, track)),
                      (phone) => { void dialPhone(phone); })}
                  />
                </VStack>
              </HStack>
          )} />
        ) : (
          <VStack
            spacing={8}
            padding={{ vertical: 26 }}
            frame={{ maxWidth: "infinity" }}
          >
            <Image
              systemName="clock.arrow.circlepath"
              font={28}
              foregroundStyle="tertiaryLabel"
            />
            <Text font="subheadline" foregroundStyle="secondaryLabel">
              {loadingManualDetail ? MANUAL_QUERY_IN_FLIGHT_TEXT : "暂无物流信息"}
            </Text>
          </VStack>
        )}
      </Section>
    </List>;
  }
}

function DetailPhoto({ image }: { image: UIImage }) {
  const dismiss = Navigation.useDismiss();
  return (
    <VStack frame={{ maxWidth: "infinity", maxHeight: "infinity" }}
      background="black" contentShape="rect" onTapGesture={dismiss}>
      <Image image={image} resizable scaleToFit frame={{ maxWidth: "infinity", maxHeight: "infinity" }} />
    </VStack>
  );
}

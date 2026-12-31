export type StatusSemantic =
  | "CANCELLED"
  | "DANGER"
  | "ORDERED"
  | "SHIPPED"
  | "PICKED"
  | "TRANSIT"
  | "DELIVERY"
  | "WAITING_PICKUP"
  | "COMPLETED"
  | "UNKNOWN";

export type StatusPresentation = {
  scope: "ORDER" | "SHIPMENT";
  semantic: StatusSemantic;
  text: string;
};

export type NormalizedStatus = StatusPresentation & {
  version: 1;
  code: string;
  priority: number;
  eventAtMs: number;
  structured: boolean;
  orderStageOnly?: boolean;
};

export type BindingSource = "interface5" | "interface6";

export type AccountBinding = {
  source: BindingSource;
  phone: string;
  boundAtMs: number;
  enhancedMode?: true;
  enhancedAtMs?: number;
  enhancedIdentityFingerprint?: string;
};

export type AccountDetailRecord = {
  waybill: string;
  companyCode: string;
  name: string;
  provider: string;
  stateNumber: number;
  updateTime: string;
  phone: string;
  channel: string;
};

export type ShipmentRoute = {
  kind: "cainiao" | "web";
  source: BindingSource;
};

export type TrackNode = {
  timeText: string;
  timeMs: number | null;
  detail: string;
  /** Optional right-column JT text; detail retains the full label and body as evidence. */
  displayContext?: string;
  /**
   * A Watch scan the Bot holds while its lagging summary catches up (the cloud record's `heldTracks`; owner
   * 2026-11-25 「所有展示面都跳过（推荐）」): the detail timeline shows it, no headline leads with it (`isHeldTrack`).
   */
  held?: true;
  statusCode: string;
  raw: Readonly<Record<string, unknown>>;
};

export type TimelinePackage = {
  provider: string;
  // Whether the provider returned a self-contained history; unrelated to delivery status.
  complete?: boolean;
  // Whether semantic/statusEventAtMs came from a provider enum rather than prose.
  structuredStatus?: boolean;
  waybill: string;
  // Exact carrier/protocol code returned by this provider. Missing on legacy data
  // and on sources that did not return a carrier field.
  rawCourierCode?: string;
  courierCode: string;
  companyName: string;
  semantic: StatusSemantic;
  statusEventAtMs: number | null;
  /** Worker projection from the selected status donor, bound to that same event. */
  normalizedStatus?: NormalizedStatus;
  latestTimeText: string;
  latestDetail: string;
  /** Display-only donor metadata, valid only for this exact projected headline. */
  headlineDisplay?: { provider: string; timeText: string; detail: string; displayContext?: string };
  tracks: readonly TrackNode[];
  successAtMs: number;
  /** Earliest list time with origin evidence, retained when list snapshots replace their nodes. */
  listOriginAtMs?: number;
  /**
   * 一次性修复标记（2026-09-06）：老版本把接口 5 按件详情并进了 feed 槽；带这个标记的 feed 包在下一次
   * 列表同步时被 feed 整包替换而不是增量合并，之后标记消失。按件详情的占位副本保留标记，不清它。
   */
  feedRebuildPending?: boolean;
};

export type ShipmentIdentity = {
  id: string;
  bindingSource: BindingSource | null;
  sourceOwner: string;
  sourceId: string;
  phoneTail: string;
  phone?: string;
  courierCode: string;
  rawCourierCode?: string;
  rawCompanyName?: string;
  companyName: string;
  carrierIsBuiltIn?: boolean;
  carrierKuaidi100Code?: string;
  carrierTableVersion?: string;
  sourceProvider?: string;
  /** Sender evidence belongs to the account list, independently of selected history. */
  sender?: boolean;
  orderId?: string;
  enhancedMode?: true;
  productImageURL?: string;
  projectedWaybill?: string;
  /** Preserved with this order after its saved association packets are replaced or pruned. */
  hadRealWaybill?: true;
  orderProjectionRetry?: {
    routeHash: string;
    failedAtMs?: number;
    /** Set when the failed attempt saw JD risk control (AGENTS §9 cooldown, 60 min). */
    riskControlAtMs?: number;
    attemptId?: string;
    attemptExpiresAtMs?: number;
    /** A completed order's latest unconfirmed empty-shell page (方案 A, user 2026-09-25). */
    emptyShellAtMs?: number;
    /** Its second empty-shell page at least one rest later: the page is never reopened. */
    emptyShellConfirmedAtMs?: number;
  };
  /**
   * AGENTS §9 (2026-09-03, D-13 ruling): a projected JD order without a causally complete H5
   * timeline reopens the union page on a detail refresh; this records that attempt so the
   * 10-minute / 60-minute (risk control) cooldown applies to the reopen as well.
   */
  jingDongH5Retry?: {
    routeHash: string;
    failedAtMs?: number;
    riskControlAtMs?: number;
    attemptId?: string;
    attemptExpiresAtMs?: number;
  };
  /**
   * 承运商先对上再推送（T23，用户 2026-09-26，其余裁决 28）：京粉页给出了这张订单的运单号，那一轮承运商却没对上，
   * 订单行就保持原样（仍是未投影的订单）。页面拿到的运单号与轨迹存在这里，之后各轮只对它补识别、不再开页；
   * 认出承运商、投影落地后清掉。
   */
  pendingProjection?: {
    waybill: string;
    timeline?: TimelinePackage | null;
    capturedAtMs: number;
  };
  accountOrder?: boolean;
  manuallyAdded: boolean;
  createdAtMs: number;
};

export type AutomaticSourceObservation = {
  source: string;
  bindingIdentity: string;
  bindingValid?: boolean;
  observedAtMs: number;
  identity: ShipmentIdentity;
  sourceTimeline: TimelinePackage;
  statusPresentation?: StatusPresentation;
  routeCapability?: ShipmentRoute | null;
  accountRecord?: AccountDetailRecord | null;
};

export type AutomaticOwnership = {
  ownerSource: string | null;
  ownerBindingIdentity: string | null;
  claimedAtMs: number;
  lastTakeoverAtMs: number;
  ownerMisses: number;
  takeoverPending: boolean;
  observations: readonly AutomaticSourceObservation[];
};

export type PickupPlatform = "cainiao" | "pinduoduo" | "fengchao";
export type PickupArtworkChoice = PickupPlatform | "jingdong" | "douyin";
export type PickupArtworkChoices = Readonly<Record<string, PickupArtworkChoice | undefined>>;

export type ParcelPickup = Readonly<{
  platform?: PickupPlatform;
  carrierCode?: string;
  cainiaoArrival?: Readonly<{ owner: string; atMs: number }>;
  cloudRecordId?: string;
  editedAtMs?: number;
  waybill: string;
  waybillGeneration: number;
  /** Original capture time, preserved if the same observation is synchronized. */
  capturedAtMs: number;
  code: string;
  locationName?: string;
  address?: string;
  completedAtMs?: number;
}>;

export type DeliveryEstimateOrigin = "moto" | "tb" | "cn" | "jd" | "pdd";

export type ParcelPlatformFields = Readonly<{
  waybill: string;
  waybillGeneration: number;
  manualTitle?: string;
  manualTitleEditedAtMs?: number;
  cloudProductName?: string;
  cloudProductNameObservedAtMs?: number;
  cloudProductNameManual?: true;
  title?: { text: string; source: "cainiao" | "jingdong" | "pinduoduo"; cainiaoTitleRank?: number };
  jdOrder?: { id: string; generation: string };
  cainiaoImage?: { url: string; generation: string; rejectedURL?: string };
  pddImage?: { url: string; association: string };
  estimate?: { text: string; source: "cainiao" | "jingdong" | "pinduoduo" | "lastscanned"; origin?: DeliveryEstimateOrigin; capturedAtMs: number };
}>;

export type PddParcelPart = Readonly<{
  waybill: string;
  shippingId?: string;
  carrierName?: string;
  status?: string;
  estimate?: string;
  summary?: string;
  imageUrl?: string;
}>;

export type PddParcelDetails = Readonly<{
  signCode?: string;
  signImageUrl?: string;
  courierName?: string;
  courierPhone?: string;
  parts?: readonly PddParcelPart[];
}>;

export type PddParcelImport = Readonly<{
  ownerKey: string;
  orderId: string;
  shippingId?: string;
  shippedAtMs?: number;
  privacyExtension?: string;
  details?: PddParcelDetails & { association: string };
}>;
export type PddCloudOrigin = Readonly<{ waybill: string; waybillGeneration: number; shippedAtMs?: number }>;
export type CloudExpressOrigin = Readonly<{ waybill: string; waybillGeneration: number }>;

export type CloudPddParcelTombstone = Readonly<{
  waybill: string;
  anchorAt: number;
  action: "deleted" | "completed";
  actedAtMs: number;
}>;

export type IgnoredCloudManualWaybill = Readonly<{
  waybill: string;
  anchorAt: number;
  ignoredAtMs: number;
}>;

export type WatchFeedbackRecord = Readonly<{
  scope: string;
  watchRecordId: string;
  waybill: string;
  action: "completed" | "deleted";
  actedAt: number;
  latestTrackAtMs: number;
}>;

export type ParcelHandoffRecord = Readonly<{
  id: string;
  kind: "handoff";
  platform?: Extract<PickupPlatform, "cainiao" | "pinduoduo">;
  waybill?: string;
  carrierCode?: string;
  code: string;
  capturedAtMs: number;
  windowStartAtMs?: number;
  windowEndAtMs?: number;
  windowText?: string;
  providerTitle?: string;
  cloudReturnPlatform?: "taobao" | "tmall" | "jd" | "pinduoduo";
  completedAtMs?: number;
  expiredAtMs?: number;
  note?: string;
  editedAtMs?: number;
}>;

export type StandaloneParcelPickup = Readonly<{
  id: string;
  kind: "pickup";
  platform?: PickupPlatform;
  smsStationName?: string;
  /** Additional location qualifiers from matching SMS notices, used only on this device. */
  smsLocationDetails?: Readonly<Record<string, readonly string[]>>;
  waybill?: string;
  carrierCode?: string;
  code: string;
  capturedAtMs: number;
  locationName?: string;
  address?: string;
  stationArrivedAtMs?: number;
  cainiaoStation?: Readonly<{ owner: string; waybillKey?: string; viaPhone: boolean; recipientOnly?: boolean }>;
  completedAtMs?: number;
  note?: string;
  editedAtMs?: number;
}>;

export type PickupCodeRecord = StandaloneParcelPickup | ParcelHandoffRecord;

export type Shipment = {
  identity: ShipmentIdentity;
  timeline: TimelinePackage;
  sourceTimeline?: TimelinePackage | null;
  manualTimelines?: readonly TimelinePackage[];
  automaticOwnership?: AutomaticOwnership;
  statusPresentation?: StatusPresentation;
  pickup?: ParcelPickup;
  platformFields?: ParcelPlatformFields;
  pddImport?: PddParcelImport;
  pddCloudOrigin?: PddCloudOrigin;
  /** Cloud-imported manual `express` parcel provenance (all non-PDD origins), used for deletion/completion tombstones. */
  cloudExpressOrigin?: CloudExpressOrigin;
  /** Set only after this shipment's trusted Cainiao H5 returned no usable timeline. */
  cainiaoH5FallbackActivatedAtMs?: number;
  /**
   * Unresolved `pending` manual / cloud-imported parcel's one durable background paid KDNiao attempt timestamp
   * for the current parcel lifecycle (`AGENTS.md §9`, 2026-10-23 "每票后台最多尝试一次，后续手动补查").
   */
  pendingKdniaoAttemptAtMs?: number;
  manualRefreshAttemptAtMs?: number;
  manualRefreshLease?: {
    attemptId: string;
    startedAtMs: number;
    expiresAtMs: number;
  };
  forcedCompletedAtMs?: number;
  /** 详情页上一轮显示的包（粘性选包，用户定 2026-09-05 晚）：下一轮默认还显示它。 */
  detailSelection?: { provider: string; selectedAtMs: number; waybill?: string; reason?: "sf_refresh_failed" };
  /**
   * 用户在详情页填的备注（用户定 2026-09-05 晚）：列表页、详情页、桌面卡片都以「状态词 · 备注」
   * 显示；详情与取件 Tab 的已关联卡片通过同一字段保存。同步合并从不改它。
   */
  note?: string;
  route?: ShipmentRoute | null;
  accountRecord?: AccountDetailRecord | null;
  /** Stable fallback when a signed row has no valid list date; also owns the existing 4-hour cancelled window. */
  settledAtMs?: number;
  /** An empty signed history exhausted its authorized refresh; hidden for seven days. */
  emptyTimelineHiddenAtMs?: number;
  /**
   * 占号时间（归属-5，用户 2026-09-25）：同一运单号上先占的那一行显示，其余挂靠隐藏。运单行取创建时间，
   * 订单取投影时刻，升级前已投影的订单记为迁移时刻；同一时刻按 id 排序。手动行不参与，不写这个字段。
   */
  occupiedAtMs?: number;
  /**
   * 承运商复用旧运单号（用户 2026-10-01/02「C 新件优先（含 A）」，四端）：新件拿走这一行的时刻。这一代之前存的旧件
   * 不是它的上一次状态：落库时不沿用旧的签收时钟（settledAtMs），这一轮当新件初次出现、不通知。见 services/waybill-reuse.ts。
   */
  waybillReuseAtMs?: number;
  /**
   * The account list row's own structured status as the Worker reported it, before an unprojected
   * order's 已揽收 is shown as 已下单 (audit L8, adopted 2026-09-25): the stored-row Home projection gate
   * reads this instead of re-mapping the raw list state code. Written by every list sync; rows stored
   * before it existed fall back to the raw code.
   */
  listStructuredSemantic?: StatusSemantic;
  /**
   * 订单先占号时（用户 2026-09-26 采纳 A）：挂靠在这一行后面的、同一运单自己的承运商记录报出的结构化状态与
   * 表头。每次落库按挂靠关系重算，只在比订单自己的状态新时被列表采用；轨迹各存各的，这里不存轨迹。
   */
  attachedCarrierStatus?: AttachedCarrierStatus;
  /**
   * 4039 R1 (owner 2026-12-08「建议都采纳」, `四端一起改`): the list status changed while its status clock stayed where it
   * was. Alignment reads that clock as unknown, so the row is out of step and gets the forced refresh, until the clock
   * moves or a node newer than the headline shown before the change arrives. Each save sets, keeps or drops it.
   */
  staleStatusClock?: StaleStatusClock;
  /**
   * 4039 review (2026-12-08), saveState cost: the raw list status and clock R1 compares, as read when this row was
   * saved, with a hash of the raw status inputs it was read from. The next save reads the previous side from it while the
   * stored row still has those inputs, instead of selecting that row's list again. A row without it, or whose inputs no
   * longer match, is read as before. Display never reads it.
   */
  rawListStatus?: RawListStatusReading;
  updatedAtMs: number;
};

export type RawListStatusReading = Readonly<{
  /** Hash of the raw status inputs the reading was taken from. */
  inputs: string;
  /** The structured list status; absent when the list had none to compare (unknown or cancelled). */
  semantic?: StatusSemantic;
  /** Its clock, 0 for none; present with `semantic`. */
  statusAtMs?: number;
}>;

export type StaleStatusClock = Readonly<{
  /** The new list status. */
  semantic: StatusSemantic;
  /** The unchanged status clock it arrived with, always > 0 (a status without a time is not R1). */
  statusAtMs: number;
  /** The headline time shown before the change, or the row's newest node then when later. */
  headlineAtMs: number;
  /**
   * The text of the headline shown before the change (4039 rule N, owner 2026-12-08 22:40「采纳」,
   * `同一时间、排在旧头条前面的也算`): a node at headlineAtMs listed ahead of that headline's own node in the same
   * timeline also counts as newer.
   */
  headlineText?: string;
}>;

export type AttachedCarrierStatus = {
  /** The attached carrier row the status was read from. */
  shipmentId: string;
  semantic: StatusSemantic;
  statusEventAtMs: number;
  normalizedStatus?: NormalizedStatus;
  latestTimeText: string;
  latestDetail: string;
};

export type PendingManualQuery = {
  id: string;
  source: BindingSource;
  waybill: string;
  phoneTail: string;
  courierCode: string;
  rawCourierCode?: string;
  companyName: string;
  createdAtMs: number;
  lastAttemptAtMs: number;
  attempts: number;
  /** A foreground-only first-round continuation still has providers to run. */
  awaitingRoundCompletion?: boolean;
  route?: ShipmentRoute | null;
};

export type ShipmentNotificationEvent = Readonly<{
  id: string;
  shipmentId: string;
  batchId?: string;
  semantic: StatusSemantic;
  title: string;
  body: string;
  iconName: string | null;
  /**
   * T23（用户 2026-09-26）：排队时这一行的承运商还没对上。不投递；承运商对上的那次存盘按当时的行重新生成标题再放行。
   */
  awaitingCarrier?: true;
  /**
   * 4039 R2 hold (owner 2026-12-08「建议都采纳」, `四端一起改`): a change to 已签收 records the headline time shown
   * before it. Delivery waits until the shown headline is newer (rule N, with signingHeadlineText), or until the row
   * will not be force-refreshed again, then sends the current presentation.
   */
  signingHeadlineAtMs?: number;
  /** The text of that headline (4039 rule N): a same-time node listed ahead of it in its timeline is newer too. */
  signingHeadlineText?: string;
  /**
   * 4039 review (2026-12-08), release rule a′ (it keeps the owner's 2026-09-24 JD rule: the 转为已签收 card's body
   * matches the list headline): B0, the latest of the headline shown and the status time before the change, without
   * stored nodes. The hold goes out at once, quoting the list headline, when that headline is newer than it. A hold
   * stored without it skips a′.
   */
  signingShownAtMs?: number;
  /** The headline shown before the change, when B0 is its time (rule N b for a′). */
  signingShownText?: string;
  /**
   * When the hold was created: the save that queued the signing. A forced refresh counts toward the hold's fallback
   * only if it started after this (4039 review (2026-12-08): the refresh that delivered the signing does not
   * count).
   */
  signingHeldAtMs?: number;
  /**
   * 4039 review (2026-12-08): the R2 hold was released and title, body, semantic and icon are the card it decided
   * on, quote included. Stored before the card is posted, so a failed post or an ended process replays the same card.
   */
  signingReleased?: true;
}>;

export type PendingEnhancementUnsubscribe = Readonly<{
  id: string;
  phone: string;
  boundAtMs: number;
  enhancedAtMs: number;
  identityFingerprint: string;
  createdAtMs: number;
}>;

export type AppState = {
  version: 2;
  revision: number;
  updatedAtMs: number;
  activeSource: BindingSource;
  bindings: readonly AccountBinding[];
  pendingQueries: readonly PendingManualQuery[];
  shipments: readonly Shipment[];
  watchSource?: { scope: string; snapshot: string; observedAtMs: number };
  watchFeedback?: readonly WatchFeedbackRecord[];
  cloudPddTombstones?: readonly CloudPddParcelTombstone[];
  ignoredCloudManualWaybills?: readonly IgnoredCloudManualWaybill[];
  migratedClearManualCloudImported_0948?: true;
  pickupCodeRecords?: readonly PickupCodeRecord[];
  pickupArtworkChoices?: PickupArtworkChoices;
  pendingNotifications?: readonly ShipmentNotificationEvent[];
  pendingEnhancementUnsubscribes?: readonly PendingEnhancementUnsubscribe[];
  /** feed 槽一次性重建已标记的时间（见 TimelinePackage.feedRebuildPending）。 */
  feedSlotRebuiltAtMs?: number;
  /** Minimal durable identities prevent retired empty histories from being reimported. */
  emptyTimelineRetirements?: readonly {
    id: string;
    source: BindingSource;
    waybill: string;
    hiddenAtMs: number;
  }[];
};

export type WidgetRow = {
  shipmentId: string;
  companyName: string;
  courierCode: string;
  accountOrder: boolean;
  waybillSuffix: string;
  semantic: StatusSemantic;
  statusLabel: string;
  pickupCode?: string;
  /** 用户备注；2×2 不显示，4×2 拼在状态词后面。旧快照没有这个字段，按空处理。 */
  note?: string;
  /** Outgoing parcel: a small gray 寄 tag follows the 2×2 status word and the 4×2 waybill tail (owner 2026-11-20). Older snapshots lack it. */
  sender?: boolean;
  latestDetail: string;
};

export type WidgetSnapshot = {
  version: 2;
  generatedAtMs: number;
  totalCount: number;
  activeCount: number;
  headline: {
    semantic: StatusSemantic;
    label: string;
    count: number;
  } | null;
  compactIcons: readonly {
    shipmentId: string;
    companyName: string;
    courierCode: string;
    accountOrder: boolean;
  }[];
  rows: readonly WidgetRow[];
};

export type GatewayCredentials = {
  token: string;
};



export type RefreshSummary = {
  platformMessage?: string;
  attempted: number;
  succeeded: number;
  failed: number;
  accountListUpdated?: boolean;
  skipReason?: "active_cross_runtime_refresh";
  /**
   * E1 (owner 2026-11-10): a list pull was answered after the refresh's account phase was stored; the
   * counts are that phase's and the refresh's per-shipment work goes on in the background.
   */
  continuing?: boolean;
  state: AppState;
  promotedPendingShipmentIds: readonly string[];
};

import { AbortController, type AbortSignal } from "scripting";
import { publishSharedData, sharedData, withSharedFileTransaction } from "./shared-file-transaction";
import { linkedTimeoutSignal, OperationTimeoutError, waitForRefresh } from "./deadline";
import { oldestBatchIndices } from "./account-sync-policy";
import type { PlatformBackgroundRun } from "./platform-web-parcels";
import type { AppState, ParcelHandoffRecord, Shipment } from "../models";
import { detectManualCarrier } from "./manual-query";
import { pendingManualPreviewShipment } from "./manual-preview";
import { pendingGenerationVersion } from "./sync/route-publications";
import {
  currentPlatformSession, notePlatformSync, onPlatformAccountsChanged, platformFieldGeneration, platformSession, saveCainiaoNickname, savePddPhoneTails, PLATFORM_NAMES, PLATFORM_SOURCES,
  type ExpressPlatform, type PlatformSession,
} from "./platform-accounts";
import { CAINIAO_LIST_PARAMETERS, CAINIAO_PICKUP_USER, CAINIAO_RECIPIENT_LIST, CAINIAO_STATION_PACKAGES,
  TAOBAO_BOUGHT_LIST, TAOBAO_LOGISTICS_DETAIL, cainiaoReadPaused,
  fetchPddBoundPhoneTails, PlatformWireError, readCainiao, readCainiaoProfileNickname, readCainiaoSenderAppointments,
  readPdd, readPddCabinet, refreshPddNickname } from "./platform-wire";
import {
  cainiaoBoundMobile, cainiaoHandoffId, cainiaoHandoffs, cainiaoPackageRows, cainiaoRecipientPageHasMore,
  cainiaoRecipientParcels, cainiaoStationArrivals, isCainiaoProbability, taobaoOrderEstimates, taobaoLogisticsEstimate,
  cainiaoStationParcelKey, cainiaoStationWaybillKey, pddCabinetParcels, pddPickupParcels, pddTimelineFromTraces,
  hasSavedPddOrderHistory, pddOrderHistoryComplete, pddOrderPageId, pddShippedAtMs, recentPddDiscovery, oldPddDiscoveryAnchor,
  type CainiaoStationArrival, type CainiaoStationSnapshot, type PddOrderPhones, type PlatformParcel,
} from "./platform-parcel-data";
import { fetchFengchaoCabinets, requestCabinetOpening } from "./fengchao-account";
import {
  fetchJdParcels, fetchPddOrderList, fetchPddParcelDetails, fetchPddOrderPhones, isJdWaybillDiscoveryCoolingDown, missingJdDeliveryEstimate,
} from "./platform-web-parcels";
import {
  eligiblePickup, hasLocalParcelTitle, jdOrderFor, enrichPlatformParcel, hasPddParcelSource, matchingCloudPddTombstone, mayDiscoverJdOrder, samePddOrder,
  acceptsPddParcelSource, deliveryEstimateApplies, displayedPlatformFields, matchPlatformParcel, samePlatformTarget, withPddOrderEvidence,
} from "./platform-parcel-merge";
import { onProjectionSceneChange, projectionSceneActive } from "./projection-viewport";
import { cachedPlatformFields, needsPlatformPickup, needsStationVisit, PlatformEstimateRound } from "./platform-refresh-needs";
import { fillCainiaoGoods, goodsQueue, isCainiaoParcel } from "./cainiao-goods";
import { needsParcelDetailFields } from "./parcel-detail-fields";
import { displayWaybill, pddDispatchTime } from "./shipment-policy";
import { normalizeWaybill } from "./status";
import { SCRIPT_BINDING_SOURCE } from "./script-source";
import { ShipmentLifecycleChangedError, shipmentLifecycleKey } from "./shipment-lifecycle";
import { attachedProjectedOrders } from "./waybill-ownership";
import {
  completeCurrentParcelCard, loadState, parcelCardKey, readAppStateSnapshot, savePlatformParcelData, visibleShipments,
} from "./storage";
import { commitManualShipmentPreview, continueManualShipmentPreview, queryManualShipmentPreview, type ManualShipmentPreview } from "./sync";
import { activePickupCards, cabinetForCard, type ParcelActivityContent } from "./parcel-pickup";
import { beginDiagnosticOperation, diagnosticErrorDetails, writeDiagnostic } from "./logger";
import { formatCjkSpacing } from "./cjk-spacing";
import {
  EXPRESS_TOAST_COPY,
  platformSyncAddedToast,
  platformSyncIncompleteAddedToast,
  platformSyncIncompleteToast,
  platformSyncReloginRequiredToast,
  platformSyncUnsuccessfulToast,
} from "./express-toast-copy";

const DISCOVERY_INTERVAL = 4 * 3_600_000;
const PDD_CABINET_LOOKUP_LIMIT = 10;
const CAINIAO_MANUAL_PAGES = 4;
const TAOBAO_ORDER_PAGES = 4;
const OBSERVED_ROWS_KEY_PREFIX = "pipi.deliveries.platform.observed.v1.";
const observedRows = new Map<ExpressPlatform, { generation: string; keys: Set<string> }>();
const regularAttempts = new Map<ExpressPlatform, { generation: string; atMs: number }>();

// A failed periodic job backs off across extension launches. New tickets and app reads stay eligible.
const BACKGROUND_RETRIES_KEY = "pipi.deliveries.platform.periodic-retries.v1";
type PeriodicRetries = NonNullable<ReturnType<typeof sharedData>["platformPeriodicRetries"]>;
type PeriodicRetry = NonNullable<PeriodicRetries[ExpressPlatform]>;
const INTERRUPTED_RETRY_MS = 15 * 60_000;

function retryDelay(platform: ExpressPlatform, streak: number): number {
  // PDD order discovery has its own four-hour retry clock in Pipi.
  return platform === "pinduoduo" ? DISCOVERY_INTERVAL :
    Math.min(24 * 3_600_000, DISCOVERY_INTERVAL * 2 ** Math.max(0, streak - 1));
}

function readPeriodicRetries(): PeriodicRetries {
  const saved = sharedData().platformPeriodicRetries;
  if (saved) return saved;
  try {
    const raw = Storage.get<string>(BACKGROUND_RETRIES_KEY, { shared: true });
    const parsed = raw && JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {
    writeDiagnostic("platform.sync.unavailable", { stage: "periodic_read" }, "warning");
  }
  return {};
}

// Commit before the first request. A crash on the second attempt leaves the normal
// interval in force. Other providers and replacement sessions own separate clocks.
function reservePeriodic(platform: ExpressPlatform, generation: string, now: number) {
  return withSharedFileTransaction(() => {
    const retries = readPeriodicRetries();
    const prior = retries[platform];
    const previous = prior?.generation === generation ? prior : undefined;
    if (previous?.pending && now < previous.pending.dueAt) return undefined;
    const retry = previous?.pending?.retry === false;
    const pending = { startedAt: now, dueAt: now + (retry ? DISCOVERY_INTERVAL : INTERRUPTED_RETRY_MS), retry };
    const attempt = { generation, failedAt: previous?.failedAt || 0, streak: previous?.streak || 0, pending };
    publishSharedData({ platformPeriodicRetries: { ...retries, [platform]: attempt } });
    return attempt;
  });
}

function settlePeriodic(platform: ExpressPlatform, attempt: PeriodicRetry, failure?: PeriodicRetry) {
  withSharedFileTransaction(() => {
    const retries = readPeriodicRetries();
    const current = retries[platform];
    if (!current || current.generation !== attempt.generation || current.failedAt !== attempt.failedAt ||
        current.pending?.startedAt !== attempt.pending?.startedAt) return;
    const next = { ...retries };
    if (failure) next[platform] = failure;
    else delete next[platform];
    publishSharedData({ platformPeriodicRetries: next });
  });
}

function readObservedRows(platform: ExpressPlatform): { generation: string; keys: Set<string> } | undefined {
  if (typeof Storage !== "undefined" && typeof Storage.get === "function") {
    try {
      const raw = Storage.get<string>(OBSERVED_ROWS_KEY_PREFIX + platform, { shared: true });
      if (!raw) return undefined;
      const parsed = JSON.parse(raw) as { generation?: unknown; keys?: unknown };
      if (typeof parsed?.generation === "string" && parsed.generation && Array.isArray(parsed.keys)) {
        return {
          generation: parsed.generation,
          keys: new Set(parsed.keys.filter((item): item is string => typeof item === "string")),
        };
      }
    } catch {
      // Fall back to in-memory map if shared Storage is unavailable.
    }
    return undefined;
  }
  return observedRows.get(platform);
}

function writeObservedRows(platform: ExpressPlatform, generation: string, keys: Set<string>): void {
  observedRows.set(platform, { generation, keys });
  if (typeof Storage !== "undefined" && typeof Storage.set === "function") {
    try {
      Storage.set(
        OBSERVED_ROWS_KEY_PREFIX + platform,
        JSON.stringify({ generation, keys: [...keys] }),
        { shared: true },
      );
    } catch {
      // Keep in-memory state if shared Storage write fails.
    }
  }
}
type PlatformSyncResult = {
  added: number;
  partial: boolean;
  changed: boolean;
  pddOrderCount?: number;
  failedStage?: string;
  cainiaoSenderOnly?: boolean;
  wireReason?: PlatformWireError["reason"] | "limited" | "no_order_data";
};
export { cainiaoVerificationUrl } from "./platform-wire";
/** Diagnostics only (D116): the stage a round is in, and the first stage that failed in a partial round. */
type PlatformSyncProgressNote = { stage: string; failedStage?: string; failure?: unknown };
// A joined caller still learns when a Cainiao round has moved on to its sender appointments.
type SenderStage = { started: boolean; listeners: Set<() => void> };
type CainiaoReadProgress = {
  limit: number; nextPage: number; reading: boolean; stationsRead: boolean; senderRead: boolean;
};
const inFlight = new Map<ExpressPlatform, {
  generation: string; task: Promise<PlatformSyncResult>; recheck: boolean; sender: SenderStage;
  cainiao?: CainiaoReadProgress;
}>();
const cainiaoProfileInFlight = new Set<string>();

type RefreshMode = "observe" | "pull" | "manual";
type ReadScope = {
  recipients: boolean;
  regular: boolean;
  periodic: boolean;
  stations: boolean;
  goods: boolean;
  estimateRound: PlatformEstimateRound;
  fieldsFor: ReturnType<typeof cachedPlatformFields>;
  jdFields: ReadonlyMap<Shipment, { title: boolean; estimate: boolean; pickup: boolean }>;
  baseObservedKeys: ReadonlySet<string>;
  pickupKeys: readonly string[];
  sourceKeysByShipment: ReadonlyMap<Shipment, readonly string[]>;
};
/** `stage: "sender"` reports a running Cainiao round that committed its recipients and now reads sender appointments. */
export type PlatformSyncProgress = (platform: ExpressPlatform, running: boolean, stage?: "sender") => void;
type PlatformRefreshIssue = { platform: ExpressPlatform; reason: "expired" | "partial" | "failed" };
type PlatformRefreshResult = {
  changed?: boolean;
  succeeded: number;
  failed: number;
  added: number;
  issues: PlatformRefreshIssue[];
  pddOrdersEmpty?: boolean;
  only?: ExpressPlatform;
};
type PlatformRefreshMeta = {
  only?: ExpressPlatform;
  failedStage?: string;
  wireReason?: string;
  cainiaoSenderOnly?: boolean;
};
const refreshResultMeta = new WeakMap<PlatformRefreshResult, PlatformRefreshMeta>();
const failedErrorStage = new WeakMap<object, string>();

function jdOrderIdentityKey(shipment: Shipment, allShipments: readonly Shipment[]): string {
  if (shipment.identity.sourceProvider?.toLowerCase() === "jingdong") {
    const directOrder = shipment.identity.accountOrder
      ? (shipment.identity.orderId || shipment.identity.sourceId || "").trim()
      : (shipment.identity.orderId || "").trim();
    if (directOrder) {
      return `jd-order:${shipment.identity.sourceOwner || ""}:${directOrder}`;
    }
  }
  for (const attached of attachedProjectedOrders(allShipments, shipment)) {
    if (attached.identity.accountOrder && attached.identity.sourceProvider?.toLowerCase() === "jingdong") {
      const orderId = (attached.identity.orderId || attached.identity.sourceId || "").trim();
      if (orderId) {
        return `jd-order:${attached.identity.sourceOwner || shipment.identity.sourceOwner || ""}:${orderId}`;
      }
    }
  }
  return `jd-row:${JSON.stringify([
    shipment.identity.sourceOwner || "",
    shipment.identity.sourceId || shipment.identity.id,
    shipment.identity.createdAtMs,
  ])}`;
}

function sourceObservedKeysFor(
  platform: ExpressPlatform,
  shipment: Shipment,
  allShipments: readonly Shipment[],
): string[] {
  if (platform === "jingdong") {
    return [`source:${jdOrderIdentityKey(shipment, allShipments)}`];
  }
  return [`source:${shipmentLifecycleKey(shipment)}`];
}

function migrateJdObservedKeys(
  keys: ReadonlySet<string>,
  allShipments: readonly Shipment[],
): { keys: Set<string>; migrated: boolean } {
  let hasLegacy = false;
  for (const key of keys) {
    if (key.startsWith("source:[") || key.startsWith("estimate:")) {
      hasLegacy = true;
      break;
    }
  }
  if (!hasLegacy) return { keys: new Set(keys), migrated: false };

  const legacyIdCreated = new Map<string, Set<string>>();
  for (const key of keys) {
    if (!key.startsWith("source:[")) continue;
    const rest = key.slice("source:".length);
    const bracketClose = rest.lastIndexOf("]:");
    const tupleText = bracketClose >= 0 ? rest.slice(0, bracketClose + 1) : rest;
    try {
      const parsed = JSON.parse(tupleText) as unknown;
      if (Array.isArray(parsed) && typeof parsed[0] === "string" && typeof parsed[1] === "number") {
        const pairKey = JSON.stringify([parsed[0], parsed[1]]);
        let bucket = legacyIdCreated.get(pairKey);
        if (!bucket) {
          bucket = new Set<string>();
          legacyIdCreated.set(pairKey, bucket);
        }
        bucket.add(key);
      }
    } catch {
      /* ignore malformed legacy entry */
    }
  }

  const next = new Set<string>();
  let migrated = false;
  for (const key of keys) {
    if (key.startsWith("estimate:")) {
      migrated = true;
      continue;
    }
    next.add(key);
  }

  for (const shipment of allShipments) {
    const attachedJd = attachedProjectedOrders(allShipments, shipment).filter(
      (row) => row.identity.accountOrder && row.identity.sourceProvider?.toLowerCase() === "jingdong",
    );
    const isJd = shipment.identity.sourceProvider?.toLowerCase() === "jingdong" || attachedJd.length > 0;
    if (!isJd) continue;

    const candidates = [shipment, ...attachedJd];
    let matchedLegacy = false;
    for (const candidate of candidates) {
      const exactLegacy = `source:${shipmentLifecycleKey(candidate)}:${normalizeWaybill(displayWaybill(candidate))}`;
      if (next.has(exactLegacy)) {
        next.delete(exactLegacy);
        matchedLegacy = true;
      }
      const pairKey = JSON.stringify([candidate.identity.id, candidate.identity.createdAtMs]);
      const matchedKeys = legacyIdCreated.get(pairKey);
      if (matchedKeys) {
        for (const legacyKey of matchedKeys) next.delete(legacyKey);
        matchedLegacy = true;
      }
    }
    if (matchedLegacy) {
      const canonical = `source:${jdOrderIdentityKey(shipment, allShipments)}`;
      next.add(canonical);
      migrated = true;
    }
  }

  return { keys: next, migrated };
}

function commitObservedKeys(
  platform: ExpressPlatform,
  generation: string,
  baseKeys: ReadonlySet<string>,
  addedKeys: Iterable<string>,
): void {
  const existing = readObservedRows(platform);
  const merged = new Set<string>(existing?.generation === generation ? existing.keys : baseKeys);
  for (const key of addedKeys) merged.add(key);
  writeObservedRows(platform, generation, merged);
}

export function platformObservationSignature(
  visible: readonly Shipment[],
  records?: AppState["pickupCodeRecords"],
  allShipments: readonly Shipment[] = visible,
): string {
  const parts: string[] = [];
  for (const shipment of visible) {
    if (needsStationVisit(shipment)) {
      parts.push("pickup:" + shipmentLifecycleKey(shipment));
    } else {
      const provider = shipment.identity.sourceProvider?.toLowerCase() || "";
      if (provider === "jingdong") {
        for (const key of sourceObservedKeysFor("jingdong", shipment, allShipments)) {
          parts.push(`source:jingdong::${key}`);
        }
      } else if (provider === "cainiao" || provider === "taobao" || provider === "pinduoduo" || provider === "fengchao" ||
          shipment.pddImport?.ownerKey) {
        parts.push(`source:${provider}:${shipment.pddImport?.ownerKey || ""}:${shipmentLifecycleKey(shipment)}`);
      }
    }
  }
  const standalone = Boolean(records?.some((row) => row.kind === "pickup" && row.platform === "cainiao" &&
    row.id.startsWith("cn-station:") && !row.completedAtMs));
  parts.push(standalone ? "cn:1" : "cn:0");
  return parts.join("\n");
}

function scopeFor(
  platform: ExpressPlatform,
  session: PlatformSession,
  visible: readonly Shipment[],
  mode: RefreshMode,
  records: AppState["pickupCodeRecords"],
  allShipments: readonly Shipment[],
  fieldsFor: ReturnType<typeof cachedPlatformFields>,
  retries?: PeriodicRetries,
): ReadScope {
  const background = retries !== undefined;
  const now = Date.now();
  let last = readObservedRows(platform);
  if (platform === "jingdong" && last?.generation === session.generation) {
    const migrated = migrateJdObservedKeys(last.keys, allShipments);
    if (migrated.migrated) {
      writeObservedRows(platform, session.generation, migrated.keys);
      last = { generation: session.generation, keys: migrated.keys };
    }
  }
  if (!last && session.syncedAtMs) {
    const seeded = new Set<string>();
    for (const shipment of visible) {
      if (shipment.identity.createdAtMs <= session.syncedAtMs) {
        if (needsStationVisit(shipment)) {
          seeded.add("pickup:" + shipmentLifecycleKey(shipment));
        } else if (shipment.identity.sourceProvider?.toLowerCase() === platform ||
          platform === "pinduoduo" && shipment.pddImport?.ownerKey === session.ownerKey ||
          platform === "jingdong" && attachedProjectedOrders(allShipments, shipment).some((row) =>
            row.identity.accountOrder && row.identity.sourceProvider?.toLowerCase() === "jingdong")) {
          for (const key of sourceObservedKeysFor(platform, shipment, allShipments)) {
            seeded.add(key);
          }
        }
      }
    }
    last = { generation: session.generation, keys: seeded };
  }
  const baseObservedKeys = last?.generation === session.generation ? new Set(last.keys) : new Set<string>();
  const keys = new Set<string>();
  const pickupKeys: string[] = [];
  const sourceKeysByShipment = new Map<Shipment, readonly string[]>();
  const estimateRound = new PlatformEstimateRound(platform, session);
  const jdFields = new Map<Shipment, { title: boolean; estimate: boolean; pickup: boolean }>();
  const requested = new Set<Shipment>();
  const manual = mode === "manual";
  for (const shipment of visible) {
    const pickup = needsPlatformPickup(shipment, platform);
    if (pickup) {
      const pickupKey = "pickup:" + shipmentLifecycleKey(shipment);
      keys.add(pickupKey);
      pickupKeys.push(pickupKey);
    }
    const provider = shipment.identity.sourceProvider?.trim().toLowerCase();
    const source = platform === "cainiao" ? isCainiaoParcel(shipment) :
      platform === "pinduoduo" ? (shipment.pddImport ? shipment.pddImport.ownerKey === session.ownerKey : provider === platform) :
      provider === platform || platform === "jingdong" && attachedProjectedOrders(allShipments, shipment).some(row =>
        row.identity.accountOrder && row.identity.sourceProvider?.toLowerCase() === "jingdong");
    if (!source || platform === "fengchao") continue;
    const shipmentKeys = sourceObservedKeysFor(platform, shipment, allShipments);
    for (const key of shipmentKeys) keys.add(key);
    sourceKeysByShipment.set(shipment, shipmentKeys);
    const fields = fieldsFor(shipment);
    const order = platform === "jingdong"
      ? jdOrderFor(shipment, attachedProjectedOrders(allShipments, shipment), session.generation)
      : shipment.pddImport?.orderId || shipment.identity.orderId || "";
    const title = manual ? !hasLocalParcelTitle(shipment) : !fields.title;
    const estimate = estimateRound.due(shipment, now, order, Boolean(fields.estimate)) ||
      (manual && missingJdDeliveryEstimate(shipment, now)) ||
      (platform === "cainiao" && mode === "pull" && !shipment.identity.sender &&
        Boolean(fields.estimate) && deliveryEstimateApplies(shipment) && needsTaobaoMap(shipment, fields, now));
    if (platform === "jingdong") {
      const waybill = normalizeWaybill(displayWaybill(shipment));
      const detail = mode !== "observe" || shipmentKeys.some(key => !baseObservedKeys.has(key));
      const discover = !order && mayDiscoverJdOrder(shipment, now) &&
        (manual || !isJdWaybillDiscoveryCoolingDown(waybill, session.generation, now));
      if (order || discover) {
        if (title || estimate || pickup) requested.add(shipment);
        jdFields.set(shipment, { title, estimate: estimate && detail, pickup });
      }
    } else if (title || estimate || platform === "pinduoduo" && !fields.productImageURL) {
      requested.add(shipment);
    }
  }
  const newKeySet = new Set([...keys].filter((key) => !baseObservedKeys.has(key)));
  const newKeys = [...newKeySet];
  const hour = background ? new Date(now).getHours() : new Date(now + 8 * 3_600_000).getUTCHours();
  const attempt = regularAttempts.get(platform);
  const lastAt = platform === "pinduoduo" ? session.lastDiscoveryAtMs : session.syncedAtMs;
  const lastTry = attempt?.generation === session.generation ? attempt.atMs : 0;
  // Match Pipi's scheduled daytime window. A newly observed parcel can still request its own data.
  const daytime = hour >= 7 && hour < 23;
  const retry = retries?.[platform];
  const backedOff = retry?.generation === session.generation && retry.failedAt > (lastAt || 0) &&
    now >= retry.failedAt && now - retry.failedAt < retryDelay(platform, retry.streak);
  const pending = retry?.generation === session.generation ? retry.pending : undefined;
  const due = (!background || daytime) && (pending ? now >= pending.dueAt :
    !backedOff && now - (lastAt || 0) >= DISCOVERY_INTERVAL && now - lastTry >= DISCOVERY_INTERVAL);
  const newSource = [...sourceKeysByShipment].some(([row, rowKeys]) =>
    requested.has(row) && rowKeys.some(key => newKeySet.has(key)) &&
    (!background || row.identity.createdAtMs > Math.max(retry?.generation === session.generation ? retry.failedAt : 0, pending?.startedAt ?? 0)));
  const standalone = platform === "cainiao" && records?.some((row) => row.kind === "pickup" && row.platform === "cainiao" &&
    (row.id.startsWith("cn-station:") || row.cainiaoStation?.owner === session.ownerKey) && !row.completedAtMs);
  const waiting = pickupKeys.length > 0 && (mode === "pull" || due || pickupKeys.some(key => newKeySet.has(key)));
  const fill = requested.size > 0 && (mode === "pull" || due || newSource);
  const recipients = manual || waiting && platform !== "jingdong" || platform === "cainiao" && fill;
  const stations = platform === "cainiao" && (manual || due || waiting || Boolean(standalone && mode === "pull"));
  const goods = platform === "cainiao" && (manual || mode === "pull" || due || newKeys.length > 0) &&
    goodsQueue(visible, session, fieldsFor).length > 0;
  const regular = manual || (platform === "jingdong" ? fill || waiting && [...jdFields.values()].some(row => row.pickup) :
    platform === "pinduoduo" ? due && daytime || fill : due);
  if (regular && !background) regularAttempts.set(platform, { generation: session.generation, atMs: now });
  return { recipients, regular, stations, goods, estimateRound, fieldsFor, jdFields, periodic: background && due && (regular || recipients),
    baseObservedKeys, pickupKeys, sourceKeysByShipment };
}

// Only one foreground import at a time may occupy the shared web viewport.
let pddImportTail = Promise.resolve();

export function waitForPddImportContinuationsForTest(): Promise<void> {
  return pddImportTail;
}

async function importPddParcels(session: PlatformSession, observations: PlatformParcel[], before: AppState,
  publish: (state: AppState) => void, background?: PlatformBackgroundRun): Promise<{ deferred: boolean; lifecycles: Set<string> }> {
  const abort = new AbortController();
  const current = () => !abort.signal.aborted && (background ? background.isCurrent() : projectionSceneActive()) &&
    currentPlatformSession("pinduoduo", session.generation) != null;
  const continuations: Array<() => Promise<void>> = [];
  const cancel = () => abort.abort();
  const stopScene = background ? undefined : onProjectionSceneChange(active => { if (!active) cancel(); });
  background?.signal.addEventListener("abort", cancel);
  const unsubscribe = onPlatformAccountsChanged(() => { if (!current()) abort.abort(); });
  let deferred = false;
  const imported = new Set<string>();
  const existing = new Set(before.shipments.map(displayWaybill));
  const targets = visibleShipments(before, Date.now(), true);
  const waiting = new Map(before.pendingQueries.map(row => [normalizeWaybill(row.waybill), row]));
  let checkedBoundPhones = false;
  try {
    for (const [index, item] of observations.entries()) {
      if (!current()) throw new PlatformWireError("changed");
      const order = item.orderIds?.length === 1 ? item.orderIds[0] : "";
      const orderPage = pddOrderPageId(order);
      const shippedAtMs = pddShippedAtMs(item, Date.now());
      const timelineFor = (traces: PlatformParcel["traces"], carrier: Pick<Shipment["identity"], "courierCode" | "companyName">) =>
        pddTimelineFromTraces(item.waybill, carrier.courierCode, carrier.companyName, traces, Date.now());
      if (existing.has(item.waybill)) {
        const prior = matchPlatformParcel(targets, item, session.ownerKey);
        if (!prior?.identity.manuallyAdded || !acceptsPddParcelSource(prior) || prior.forcedCompletedAtMs ||
            !order || !item.shippingId) continue;
        const dispatch = orderPage ? shippedAtMs || pddDispatchTime(prior) : 0;
        if (pddOrderHistoryComplete(timelineFor(item.traces, prior.identity), dispatch) ||
            hasSavedPddOrderHistory(prior, item.waybill, dispatch)) continue;
        if (prior.pddImport && !samePddOrder(prior.pddImport,
          { ownerKey: session.ownerKey, orderId: order, shippingId: item.shippingId })) continue;
        const detail = await fetchPddParcelDetails(session, item.shippingId, item.waybill, false, false, false,
          current, abort.signal, true, background, order, undefined, undefined, dispatch).catch(() => undefined);
        if (!current()) throw new PlatformWireError("changed");
        if (detail && timelineFor(detail.traces, prior.identity) &&
            readAppStateSnapshot().state.shipments.some(row => samePlatformTarget(prior, row))) {
          observations[index] = { ...item, traces: detail.traces };
        }
        continue;
      }
      // A pending lookup is not an imported shipment. Its generation must still match
      // the one that existed before the order page was requested.
      const queued = waiting.get(item.waybill);
      const unchanged = (state: AppState) => {
        if (state.shipments.some(row => displayWaybill(row) === item.waybill)) return false;
        const live = state.pendingQueries.find(row => normalizeWaybill(row.waybill) === item.waybill);
        return queued ? !!live && pendingGenerationVersion(live) === pendingGenerationVersion(queued) : !live;
      };
      const canImport = (state: AppState, now: number) => {
        if (!state.cloudPddTombstones?.length) return true;
        const anchor = oldPddDiscoveryAnchor(item, now);
        return !anchor || matchingCloudPddTombstone(state.cloudPddTombstones, item.waybill, anchor)?.action !== "deleted";
      };
      const { state } = readAppStateSnapshot();
      if (!unchanged(state) || !canImport(state, Date.now())) continue;
      const presentation = await detectManualCarrier(item.waybill, { signal: abort.signal,
        ...(background ? { deadlineAtMs: background.deadlineAtMs, allowPaidClassify: false } : {}),
      }).catch(() => null);
      if (!current()) throw new PlatformWireError("changed");
      if (!presentation) {
        if (background) deferred = true;
        continue;
      }
      let phones: PddOrderPhones = {};
      if (presentation.requiresPhoneTail) {
        if (!checkedBoundPhones) {
          const fetched = await fetchPddBoundPhoneTails(session, abort.signal).catch(() => []);
          if (!current()) throw new PlatformWireError("changed");
          if (fetched.length) savePddPhoneTails(session.generation, fetched);
          checkedBoundPhones = true;
        }
        if (item.shippingId && item.orderIds?.length === 1) {
          phones = await fetchPddOrderPhones(session, item.orderIds[0], item.waybill, current,
            abort.signal, background).catch(() => ({}));
          if (!current()) break;
        }
      }
      const listTimeline = timelineFor(item.traces, presentation);
      let detailParcel: PlatformParcel | undefined;
      if (!pddOrderHistoryComplete(listTimeline, orderPage ? shippedAtMs : 0) && item.shippingId && order) {
        detailParcel = await fetchPddParcelDetails(
          session, item.shippingId, item.waybill, !item.title, !item.estimate, !item.productImageURL, current,
          abort.signal, true, background, order, undefined, undefined, shippedAtMs,
        ).catch(() => undefined);
      }
      if (!current()) break;
      const now = Date.now();
      const detailTimeline = timelineFor(detailParcel?.traces, presentation);
      const pddTimeline = detailTimeline ?? listTimeline;
      if (detailTimeline && detailParcel) observations[index] = { ...item, traces: detailParcel.traces };
      const hasOrderEvidence = !!(pddTimeline || shippedAtMs);
      let preview: Awaited<ReturnType<typeof queryManualShipmentPreview>> | null = null;
      if (queued && !hasOrderEvidence) continue;
      // The picker sends only the waybill. Its supplied phone becomes the saved recipient.
      if (!queued) {
        preview = await queryManualShipmentPreview({
          waybill: item.waybill,
          phoneTail: phones.recipientTail,
          presentation,
          ...(background ? { deadlineAtMs: background.deadlineAtMs } : {}),
        }).catch(() => null);
      }
      if (!current()) break;
      if (background && !preview?.hasTimedResult && !hasOrderEvidence) {
        // Keep the other orders eligible even if this one needs a paid continuation in the app.
        deferred = true;
        continue;
      }
      if (!preview?.shipment && !hasOrderEvidence) continue;
      if (!preview?.hasTimedResult && preview?.roundComplete !== false && !hasOrderEvidence) continue;
      const pddImport = {
        ownerKey: session.ownerKey,
        orderId: item.orderIds?.[0] || "",
        ...(phones.privacyExtension ? { privacyExtension: phones.privacyExtension } : {}),
        ...(item.shippingId && item.orderIds?.length === 1 ? { shippingId: item.shippingId } : {}),
      };
      if (!preview && hasOrderEvidence) {
        const pending = queued ?? {
          id: `${SCRIPT_BINDING_SOURCE}:${item.waybill}`,
          source: SCRIPT_BINDING_SOURCE,
          waybill: item.waybill,
          phoneTail: phones.recipientTail || "",
          courierCode: presentation.courierCode,
          companyName: presentation.companyName,
          createdAtMs: now,
          lastAttemptAtMs: now,
          attempts: 1,
          route: null,
        };
        preview = {
          shipment: { ...pendingManualPreviewShipment(pending), updatedAtMs: now },
          pending: queued ? null : pending,
          routeUrl: "",
          commitBase: { shipment: null, pending: queued ?? null },
          hasTimedResult: true,
          roundComplete: !!queued,
        };
      }
      if (!preview) continue;
      let mergedShipment = preview.shipment
        ? withPddOrderEvidence({ ...preview.shipment, pddImport }, pddTimeline, shippedAtMs, now) : null;
      if (mergedShipment && (item.productImageURL || item.title || item.estimate || phones.recipientTail)) {
        mergedShipment = enrichPlatformParcel(mergedShipment, { source: item.source, waybill: item.waybill,
          title: item.title, estimate: item.estimate, productImageURL: item.productImageURL,
          shippingId: item.shippingId, orderIds: item.orderIds, recipientTail: phones.recipientTail }, now, undefined, session.ownerKey);
      }
      if (mergedShipment && detailParcel) {
        mergedShipment = enrichPlatformParcel(mergedShipment, { ...detailParcel, traces: undefined }, now, undefined, session.ownerKey);
      }
      // PDD contributes history. Only the ordinary manual preview can finish the foreground round.
      const continueRound = !background && preview.roundComplete === false && !!preview.pending;
      const hasTimedResult = preview.hasTimedResult || hasOrderEvidence;
      const lifecycle = continueRound && hasTimedResult && mergedShipment ? shipmentLifecycleKey(mergedShipment) : null;
      const tagged: ManualShipmentPreview = {
        ...preview,
        canCommit: (state, now) => {
          if (!unchanged(state)) throw new ShipmentLifecycleChangedError();
          return canImport(state, now);
        },
        hasTimedResult,
        publishedImport: lifecycle ? state => {
          if (!current() || !canImport(state, Date.now())) return undefined;
          return state.shipments.find(row => shipmentLifecycleKey(row) === lifecycle &&
            row.identity.manuallyAdded && !row.forcedCompletedAtMs && displayWaybill(row) === item.waybill &&
            !!row.pddImport && samePddOrder(row.pddImport, pddImport));
        } : undefined,
        roundComplete: !continueRound,
        shipment: mergedShipment,
      };
      try {
        const committed = commitManualShipmentPreview(tagged);
        if (!canImport(committed, Date.now())) continue;
        publish(committed);
        let final = committed;
        if (continueRound && current()) {
          const finish = () => continueManualShipmentPreview(tagged, { signal: abort.signal, pddTimeline: pddTimeline ?? null });
          if (tagged.publishedImport) {
            continuations.push(async () => {
              const result = await finish();
              if (result.refreshed && current()) publish(readAppStateSnapshot().state);
            });
          } else {
            final = (await finish()).state;
            publish(final);
          }
        }
        const saved = final.shipments.find(row => displayWaybill(row) === item.waybill);
        if (saved?.pddImport?.ownerKey === session.ownerKey && saved.pddImport.orderId === pddImport.orderId) {
          imported.add(shipmentLifecycleKey(saved));
        }
      } catch (error) {
        if (!current()) throw new PlatformWireError("changed");
        if (error instanceof ShipmentLifecycleChangedError) continue;
        if (background) deferred = true;
        writeDiagnostic("platform.pdd.import.unavailable", {}, "warning");
      }
    }
    return { deferred, lifecycles: imported };
  } finally {
    background?.signal.removeEventListener("abort", cancel);
    const release = () => { stopScene?.(); unsubscribe(); };
    if (continuations.length && !abort.signal.aborted) {
      pddImportTail = pddImportTail.then(async () => {
        for (const run of continuations) {
          if (!current()) break;
          try { await run(); }
          catch (error) {
            if (current() && !(error instanceof ShipmentLifecycleChangedError)) {
              writeDiagnostic("platform.pdd.import.unavailable", {}, "warning");
            }
          }
        }
      }).catch(() => {
        writeDiagnostic("platform.pdd.import.unavailable", {}, "warning");
      }).finally(release);
    } else release();
  }
}

async function readCainiaoStations(
  session: PlatformSession, observed: AppState, now: number, current: () => boolean, signal?: AbortSignal,
): Promise<CainiaoStationSnapshot> {
  async function readPackages(viaPhone: boolean, mobile?: string) {
    const data = await readCainiao(session, CAINIAO_STATION_PACKAGES, {
      source: "ST_SCAN", traceId: now + (viaPhone ? "-ph" : "-app"),
      ...(mobile ? { searchTypes: ["01"], searchValue: mobile, pageSize: 50, pageNum: 1 } : {}),
    }, signal).catch(() => undefined);
    return data ? cainiaoStationArrivals(data, viaPhone, now) : undefined;
  }
  const base = await readPackages(false);
  const baseWaybills = new Set(base?.parcels.map((item) => cainiaoStationWaybillKey(item.waybill)));
  const baseCodes = new Set(base?.parcels.map((item) => cainiaoStationParcelKey({ ...item, waybill: "" })));
  const unseenPhonePickup = observed.pickupCodeRecords?.some((row) =>
    row.kind === "pickup" && !row.completedAtMs && row.cainiaoStation?.owner === session.ownerKey &&
    row.cainiaoStation.viaPhone && !(row.cainiaoStation.waybillKey ? baseWaybills.has(row.cainiaoStation.waybillKey) :
      baseCodes.has(cainiaoStationParcelKey({ waybill: "", code: row.code, name: row.locationName,
        address: row.address, stationArrivedAtMs: row.stationArrivedAtMs }))));
  const needsPhone = !base || base.empty || Boolean(unseenPhonePickup);
  if (!current()) throw new PlatformWireError("changed");
  const user = needsPhone ? await readCainiao(session, CAINIAO_PICKUP_USER, {}, signal).catch(() => undefined) : undefined;
  const bound = user ? cainiaoBoundMobile(user) : undefined;
  if (!current()) throw new PlatformWireError("changed");
  const phone = bound?.mobile ? await readPackages(true, bound.mobile) : undefined;
  const merged = new Map<string, CainiaoStationArrival>();
  const occurrences = [new Map<string, number>(), new Map<string, number>()];
  for (const parcel of [...(base?.parcels ?? []), ...(phone?.parcels ?? [])]) {
    let key = (parcel.taken ? "taken:" : "active:") + cainiaoStationParcelKey(parcel);
    if (!parcel.waybill) {
      const counts = occurrences[parcel.viaPhone ? 1 : 0];
      const index = (counts.get(key) ?? 0) + 1;
      counts.set(key, index);
      key = JSON.stringify([key, index]);
    }
    const previous = merged.get(key);
    merged.set(key, previous ? {
      ...previous,
      name: previous.name || parcel.name, address: previous.address || parcel.address, code: previous.code || parcel.code,
      orderIds: previous.orderIds?.length ? previous.orderIds : parcel.orderIds,
      carrierCode: previous.carrierCode || parcel.carrierCode, carrierName: previous.carrierName || parcel.carrierName,
      stationDispatch: previous.stationDispatch || parcel.stationDispatch,
      viaPhone: previous.viaPhone && parcel.viaPhone,
    } : parcel);
  }
  return {
    parcels: [...merged.values()],
    accountComplete: Boolean(base?.complete && (!needsPhone || phone?.complete || (bound?.recognized && !bound.mobile))),
    phoneComplete: Boolean(phone?.complete),
  };
}

function needsTaobaoMap(row: Shipment, fields: ReturnType<typeof displayedPlatformFields>, now: number): boolean {
  if (fields.estimateSource === "moto") return false;
  // Cloud promises stay visible while a manual refresh checks the local order.
  const local = displayedPlatformFields(row, now).estimate;
  return !local || isCainiaoProbability(local);
}

async function supplementTaobaoEstimates(recipients: PlatformParcel[], visible: readonly Shipment[],
  session: PlatformSession, now: number, fieldsFor: ReadScope["fieldsFor"], requestMap: boolean,
  current: () => boolean, signal?: AbortSignal) {
  const wanted = new Map<string, string>();
  const mapTargets = new Set<string>();
  for (const item of recipients) {
    if (item.taken || !item.waybill || !item.taobaoTradeId) continue;
    const row = matchPlatformParcel(visible, item, session.ownerKey);
    if (!row || row.identity.sender || !deliveryEstimateApplies(row)) continue;
    const fields = fieldsFor(row);
    if (fields.estimateSource === "moto") continue;
    if (requestMap && needsTaobaoMap(row, fields, now)) mapTargets.add(item.waybill);
    const prior = wanted.get(item.waybill);
    const resolved = item.estimate && !isCainiaoProbability(item.estimate);
    wanted.set(item.waybill, resolved || prior !== undefined && prior !== item.taobaoTradeId ? "" : item.taobaoTradeId);
  }
  const orders = new Set([...wanted.values()].filter(Boolean));
  if (!orders.size || signal?.aborted) return;
  async function read(api: string, params: Parameters<typeof readCainiao>[2]) {
    if (!current() || signal?.aborted) throw new PlatformWireError("changed");
    if (cainiaoReadPaused(session.generation)) return {};
    try {
      return await readCainiao(session, api, params, signal);
    } catch (error) {
      if (!(error instanceof PlatformWireError) || error.reason === "changed" || signal?.aborted) throw error;
      writeDiagnostic("platform.parcel_detail.unavailable", { sourceProvider: "cainiao", ...diagnosticErrorDetails(error) }, "warning");
      return {};
    }
  }
  const seen = new Set<string>();
  const list: ReturnType<typeof taobaoOrderEstimates> = new Map();
  for (let page = 1; page <= TAOBAO_ORDER_PAGES && orders.size; page++) {
    const data = await read(TAOBAO_BOUGHT_LIST, { page, tabCode: "all", appVersion: "1.0", appName: "tborder" });
    const before = seen.size;
    for (const [id, order] of taobaoOrderEstimates(data, orders, now, seen)) {
      list.set(id, order);
      orders.delete(id);
    }
    if (seen.size === before) break;
  }
  const estimates = new Map<string, string>();
  for (const [mailNo, tradeId] of wanted) {
    if (!tradeId) continue;
    const order = list.get(tradeId);
    if (order?.estimate) {
      estimates.set(mailNo, order.estimate);
    } else if (mapTargets.has(mailNo)) {
      const detail = await read(TAOBAO_LOGISTICS_DETAIL, {
        appVersion: "3.0", appName: "tborder", OrderType: "OrderDetail", archive: false, templateConfigVersion: "0",
        bizOrderId: order?.mainOrderId || tradeId, page: "1",
        extParams: JSON.stringify({ logistic: { mailNo }, inner: "1", isLogisticDetail: "true", isWeex: "true",
          isTBH5: "true", isH5: "true", isTb: false, newH5: "external" }),
        condition: JSON.stringify({ version: "1.0.0" }),
      });
      estimates.set(mailNo, taobaoLogisticsEstimate(detail, mailNo, now));
    }
  }
  recipients.forEach((item, i) => {
    if (item.taken || !item.taobaoTradeId || wanted.get(item.waybill) !== item.taobaoTradeId) return;
    const estimate = estimates.get(item.waybill);
    if (estimate) recipients[i] = { ...item, estimate, estimateOrigin: "tb" };
  });
}

async function syncPlatform(
  platform: ExpressPlatform, session: PlatformSession, scope: ReadScope, publish: (state: AppState) => void,
  before: AppState, visible: readonly Shipment[], onSenderStage: () => void,
  note: PlatformSyncProgressNote,
  mode: RefreshMode, cainiao?: CainiaoReadProgress, background?: PlatformBackgroundRun,
): Promise<PlatformSyncResult> {
  const signal = background?.signal;
  const current = () => (background ? background.isCurrent() : projectionSceneActive()) &&
    currentPlatformSession(platform, session.generation) != null;
  if (!current()) throw new PlatformWireError("changed");
  const now = Date.now();
  let changed = false;
  const persist = (value: Omit<Parameters<typeof savePlatformParcelData>[0], "observed" | "owner" | "current">,
    observed = before) => {
    if (!current()) throw new PlatformWireError("changed");
    const saved = savePlatformParcelData({ ...value, observed, owner: session.ownerKey, current }, Date.now());
    changed ||= saved.changed;
    publish(saved.state);
    return saved;
  };
  let succeeded = Boolean(cainiao?.stationsRead || cainiao?.senderRead);
  let failed = false;
  async function read(stage: string, operation: () => Promise<void>) {
    if (!current()) throw new PlatformWireError("changed");
    note.stage = stage;
    try {
      await operation();
      succeeded = true;
    } catch (error) {
      if (!current()) throw error;
      failed = true;
      if (!note.failedStage) {
        note.failedStage = stage;
        note.failure = error;
      }
    }
  }
  if (platform === "cainiao") {
    const progress = cainiao!;
    const readStage = (recipient: boolean) => read(recipient ? "cainiao_recipient" : "cainiao_sender", async () => {
      const stage = recipient ? "cainiao_recipient" : "cainiao_sender";
      const started = Date.now();
      let commitStarted: number | undefined;
      let pageFailure: unknown;
      try {
        if (recipient) {
          const recipients: PlatformParcel[] = [];
          let nextPage = scope.recipients || progress.limit === CAINIAO_MANUAL_PAGES ? progress.nextPage : 0;
          while (nextPage && nextPage <= progress.limit) {
            if (!current()) throw new PlatformWireError("changed");
            const page = nextPage;
            try {
              const data = await readCainiao(session, CAINIAO_RECIPIENT_LIST, { ...CAINIAO_LIST_PARAMETERS, currentPage: page }, signal);
              if (page > 1 && !cainiaoPackageRows(data)) throw new PlatformWireError("unavailable");
              recipients.push(...cainiaoRecipientParcels(data, now));
              nextPage = cainiaoRecipientPageHasMore(data, page, now) ? page + 1 : 0;
            } catch (error) {
              if (page === 1 || !current()) throw error;
              pageFailure = error;
              failed = true;
              note.failedStage = stage;
              note.failure = error;
              break;
            }
          }
          if (recipients.length && current()) {
            await supplementTaobaoEstimates(recipients, visible, session, now, scope.fieldsFor, mode !== "observe", current, signal);
          }
          commitStarted = Date.now();
          progress.reading = false;
          if (recipients.length) persist({ parcels: recipients, cainiaoGeneration: platformFieldGeneration(session) });
          if (!pageFailure) {
            scope.estimateRound.observeBatch(visible, recipients);
            scope.estimateRound.commit();
          }
          progress.nextPage = nextPage;
          if (!progress.stationsRead && (scope.stations || progress.limit === CAINIAO_MANUAL_PAGES)) {
            const stationDispatches = new Set(recipients.filter((parcel) => parcel.stationDispatch).map((parcel) => parcel.waybill));
            const observed = readAppStateSnapshot().state;
            if (!current()) throw new PlatformWireError("changed");
            const stations = await readCainiaoStations(session, observed, now, current, signal);
            if (stations.parcels.length || stations.accountComplete || stations.phoneComplete) {
              persist({ parcels: [], cainiaoStations: {
                ...stations, parcels: stations.parcels.map((parcel) => stationDispatches.has(parcel.waybill)
                  ? { ...parcel, stationDispatch: true } : parcel),
              } }, observed);
            }
            progress.stationsRead = true;
          }
        } else {
          const known = (loadState().pickupCodeRecords || []).filter((row): row is ParcelHandoffRecord => row.kind === "handoff" &&
            row.platform === "cainiao" && row.id.startsWith("cn-handoff:") && !row.completedAtMs && !row.expiredAtMs);
          const data = await readCainiaoSenderAppointments(session, (ids) => {
            if (!known.length) return false;
            const observed = new Set(ids.map(id => cainiaoHandoffId(session.ownerKey, id)));
            return known.some(row => !observed.has(row.id));
          }, signal);
          commitStarted = Date.now();
          persist({
            parcels: [], handoffs: cainiaoHandoffs(data, session.ownerKey, now, known),
            sentHandoffIds: data.sentOrders.map((id) => cainiaoHandoffId(session.ownerKey, id)),
          });
          if (data.incomplete) throw new PlatformWireError("unavailable");
          progress.senderRead = true;
        }
        if (!current() || !notePlatformSync(platform, session.generation, Date.now())) throw new PlatformWireError("changed");
        if (recipient && !pageFailure) {
          const sourceKeys = scope.recipients ? [...scope.sourceKeysByShipment.values()].flat() : [];
          commitObservedKeys(platform, session.generation, scope.baseObservedKeys, [...scope.pickupKeys, ...sourceKeys]);
        }
        writeDiagnostic("platform.cainiao.sync.completed", { stage, durationMs: Date.now() - started,
          result: pageFailure ? "partial" : "succeeded", ...(pageFailure ? diagnosticErrorDetails(pageFailure) : {}) },
        pageFailure ? "warning" : "info");
      } catch (error) {
        if (recipient) progress.reading = false;
        writeDiagnostic("platform.cainiao.sync.failed", {
          stage: stage + (commitStarted === undefined ? "_request" : "_commit"),
          durationMs: Date.now() - started,
          result: error instanceof PlatformWireError ? error.reason : "failed",
          ...diagnosticErrorDetails(error),
        }, "warning");
        throw error;
      }
    });
    if ((scope.recipients || scope.stations) && (progress.nextPage || !progress.stationsRead)) await readStage(true);
    if ((scope.regular || progress.limit === CAINIAO_MANUAL_PAGES) && !progress.senderRead) {
      // The recipient sync time is already published; the same round continues with sender appointments.
      if (scope.recipients && succeeded) onSenderStage();
      await readStage(false);
    }
    if ((scope.goods || scope.recipients) && current()) {
      const goods = fillCainiaoGoods(session, publish, current, signal, background?.deadlineAtMs).catch(() => {
        writeDiagnostic("platform.parcel_detail.unavailable", { sourceProvider: platform }, "warning");
      });
      if (background) await goods;
      if (!scope.regular && !scope.recipients && !scope.stations) succeeded = true;
    }
  } else if (platform === "fengchao") {
    note.stage = "fengchao_cabinets";
    const saved = persist({ parcels: [], cabinets: await fetchFengchaoCabinets(session, signal) });
    if (!notePlatformSync(platform, session.generation, Date.now(), { cabinetLinks: saved.cabinetLinks })) {
      throw new PlatformWireError("changed");
    }
    commitObservedKeys(platform, session.generation, scope.baseObservedKeys, [
      ...scope.pickupKeys,
      ...[...scope.sourceKeysByShipment.values()].flat(),
    ]);
    return { added: 0, partial: false, changed };
  } else if (platform === "jingdong") {
    note.stage = "jd_sync_orders";
    const data = await fetchJdParcels(session, visible, (parcels) => persist({ parcels }), {
      allShipments: before.shipments,
      estimateShipments: [...scope.jdFields].filter(([, fields]) => fields.estimate).map(([row]) => row),
      requested: mode === "manual" ? undefined : scope.jdFields,
      estimateRound: scope.estimateRound,
      bypassEstimateCooldown: mode === "manual",
      background,
    });
    try {
      if (!current()) throw new PlatformWireError("changed");
      if (data.parcels.length) persist({ parcels: data.parcels });
      scope.estimateRound.commit();
      if (!notePlatformSync(platform, session.generation, Date.now())) {
        throw new PlatformWireError("changed");
      }
      const succeededJdKeys: string[] = [...scope.pickupKeys];
      for (const [shipment, shipmentKeys] of scope.sourceKeysByShipment) {
        if (!data.uncompletedShipments.has(shipment)) {
          succeededJdKeys.push(...shipmentKeys);
        }
      }
      commitObservedKeys(platform, session.generation, scope.baseObservedKeys, succeededJdKeys);
    } catch (error) {
      writeDiagnostic("platform.jingdong.sync.failed", { stage: "jd_sync_save",
        result: error instanceof PlatformWireError ? error.reason : "failed", ...diagnosticErrorDetails(error) }, "warning");
      throw error;
    }
    const partial = data.uncompletedShipments.size > 0;
    if (partial) note.failedStage = "jd_sync_detail";
    return { added: 0, partial, changed, ...(partial ? { failedStage: "jd_sync_detail" } : {}) };
  } else {
    let added = 0;
    let pddOrderCount: number | undefined;
    const readOrders = () => read("pdd_orders", async () => {
      const captured = await fetchPddOrderList(session, background);
      const observedAt = Date.now();
      const orders = captured.orders.filter((parcel) => recentPddDiscovery(parcel, observedAt));
      const discover = !background || scope.periodic;
      const imported = discover ? await importPddParcels(session, orders, before, publish, background) : undefined;
      const saved = persist({ parcels: orders }, readAppStateSnapshot().state).state;
      const previouslyVisible = new Set(visible.map(displayWaybill));
      const orderBills = new Set(orders.map(order => order.waybill));
      added = visibleShipments(saved).filter(row => row.pddImport?.ownerKey === session.ownerKey &&
        !previouslyVisible.has(displayWaybill(row)) && orderBills.has(displayWaybill(row))).length;
      if (!captured.partial) {
        scope.estimateRound.observeBatch(visible, orders);
        scope.estimateRound.commit();
      }
      if (captured.partial) {
        failed = true;
        note.failedStage ??= "pdd_orders";
        return;
      }
      if (imported?.deferred) throw new PlatformWireError("unavailable");
      if (!notePlatformSync(platform, session.generation, Date.now(), { discovery: discover })) {
        throw new PlatformWireError("changed");
      }
      pddOrderCount = orders.length;
      const completedKeys = [...scope.sourceKeysByShipment.values()].flat();
      if (imported?.lifecycles.size) {
        for (const row of saved.shipments) {
          if (row.pddImport?.ownerKey === session.ownerKey && imported.lifecycles.has(shipmentLifecycleKey(row)) &&
              !needsParcelDetailFields(row)) {
            completedKeys.push(...sourceObservedKeysFor(platform, row, saved.shipments));
          }
        }
      }
      commitObservedKeys(platform, session.generation, scope.baseObservedKeys, completedKeys);
    });
    // A slow order page must not consume the extension's entire budget ahead of a waiting parcel.
    const needsPickup = (row: Shipment) => mode === "manual" ? eligiblePickup(row) : needsPlatformPickup(row, "pinduoduo");
    const pickupFirst = background && scope.regular && visible.some(needsPickup);
    if (scope.regular && !pickupFirst) await readOrders();
    const observed = scope.regular ? readAppStateSnapshot().state : before;
    const waiting = visibleShipments(observed).filter(needsPickup);
    if (waiting.length) await read("pdd_pickup", async () => {
      const data = await readPdd(session, "/api/express_trackbox/station/package", {
        entry_source: "8", dynamic_qrcode: false, install_token: "", dp_source: "", redirect_app: false,
      }, false, signal);
      const parcels = pddPickupParcels(data);
      const saved = persist({ parcels }, observed).state;
      const complete = new Set(parcels.filter((parcel) => parcel.code && parcel.address).map((parcel) => parcel.waybill));
      const cabinetWaybills = new Set(visibleShipments(saved).filter((row) => needsPickup(row) &&
        (hasPddParcelSource(row) || (row.pickup?.platform === "pinduoduo" && !row.pickup.completedAtMs)) &&
        !(row.pickup?.code && row.pickup.address)).map(displayWaybill).filter((id) => id && !complete.has(id)));
      for (const waybill of [...cabinetWaybills].slice(0, PDD_CABINET_LOOKUP_LIMIT)) {
        if (!current()) throw new PlatformWireError("changed");
        const cabinet = await readPddCabinet(session, waybill, signal).catch(() => undefined);
        const details = cabinet ? pddCabinetParcels(cabinet, waybill) : [];
        if (details.length) persist({ parcels: details }, saved);
      }
      if (!current()) throw new PlatformWireError("changed");
      if ((!scope.regular || pddOrderCount !== undefined) && !notePlatformSync(platform, session.generation, Date.now())) {
        throw new PlatformWireError("changed");
      }
      commitObservedKeys(
        platform,
        session.generation,
        scope.baseObservedKeys,
        waiting.map((shipment) => "pickup:" + shipmentLifecycleKey(shipment)),
      );
    });
    if (pickupFirst) await readOrders();
    if (!succeeded) throw (note.failure instanceof PlatformWireError ? note.failure : new PlatformWireError("unavailable"));
    return { added, partial: failed, changed, pddOrderCount, ...(note.failedStage ? { failedStage: note.failedStage } : {}) };
  }
  if (!succeeded) throw (note.failure instanceof PlatformWireError ? note.failure : new PlatformWireError("unavailable"));
  const partialWireReason = note.failure instanceof PlatformWireError ? note.failure.reason : undefined;
  return {
    added: 0,
    partial: failed,
    changed,
    ...(note.failedStage ? { failedStage: note.failedStage } : {}),
    ...(partialWireReason ? { wireReason: partialWireReason } : {}),
    ...(platform === "cainiao" && !scope.recipients ? { cainiaoSenderOnly: true } : {}),
  };
}

export async function refreshBackgroundPlatformParcels(
  publish: (state: AppState) => void, deadlineAtMs: number, parent: AbortSignal, ownsLease: () => boolean,
  widgetTimeline = false,
): Promise<PlatformRefreshResult | undefined> {
  const remaining = deadlineAtMs - Date.now();
  if (remaining <= 0 || parent.aborted || !ownsLease()) return;
  const timeout = linkedTimeoutSignal(remaining, parent);
  const isCurrent = () => !timeout.signal.aborted && Date.now() < deadlineAtMs && ownsLease();
  try {
    return await waitForRefresh(refreshPlatformParcels(publish, "observe", undefined, undefined,
      { signal: timeout.signal, isCurrent, deadlineAtMs, widgetTimeline }), deadlineAtMs, timeout.signal);
  } finally {
    timeout.cancel();
    timeout.dispose();
  }
}

async function runBackgroundPlatform<T>(
  parent: PlatformBackgroundRun, shareBrowser: boolean, run: (child: PlatformBackgroundRun) => Promise<T>,
): Promise<T> {
  const now = Date.now();
  const remaining = parent.deadlineAtMs - now;
  if (!parent.isCurrent() || remaining <= 0) throw new PlatformWireError("changed");
  // Both pages use one H5 queue. The second may use all time left by the first.
  // Leave a short margin for the round to commit retry state before its parent expires.
  const available = remaining - Math.min(100, Math.floor(remaining / 10));
  const budget = shareBrowser ? Math.floor(available / 2) : available;
  const deadlineAtMs = now + budget;
  const timeout = linkedTimeoutSignal(budget, parent.signal);
  const isCurrent = () => parent.isCurrent() && !timeout.signal.aborted && Date.now() < deadlineAtMs;
  try {
    return await waitForRefresh(run({ signal: timeout.signal, deadlineAtMs, isCurrent }), deadlineAtMs, timeout.signal);
  } finally {
    timeout.cancel();
    timeout.dispose();
  }
}

export async function refreshPlatformParcels(
  publish: (state: AppState) => void, mode: RefreshMode, only?: ExpressPlatform,
  onProgress?: PlatformSyncProgress, background?: PlatformBackgroundRun & { widgetTimeline?: boolean },
): Promise<PlatformRefreshResult> {
  const summary: PlatformRefreshResult = { succeeded: 0, failed: 0, added: 0, issues: [] };
  if (only) refreshResultMeta.set(summary, { only });
  if (!(background ? background.isCurrent() : projectionSceneActive())) return summary;
  const sessions = (only ? [only] : PLATFORM_SOURCES).flatMap((platform) => {
    try {
      const session = platformSession(platform);
      return session ? [{ platform, session }] : [];
    } catch (error) {
      if (!background) throw error;
      writeDiagnostic("platform.sync.unavailable", { sourceProvider: platform, stage: "account_read",
        ...diagnosticErrorDetails(error) }, "warning");
      return [];
    }
  });
  if (!sessions.length) return summary;
  const retries = background ? readPeriodicRetries() : undefined;
  const failures = new Map<ExpressPlatform, PeriodicRetry>();
  let snapshot: ReturnType<typeof readSnapshot> | undefined;
  const readSnapshot = () => {
    const { state } = readAppStateSnapshot();
    const visible = visibleShipments(state);
    return { state, visible, fieldsFor: cachedPlatformFields(state, visible, Date.now()) };
  };
  const scheduled = background?.widgetTimeline ? oldestBatchIndices(sessions.map(({ platform, session }) => {
    const last = platform === "pinduoduo" ? session.lastDiscoveryAtMs : session.syncedAtMs;
    const retry = retries?.[platform];
    const attempted = retry?.generation === session.generation ? retry : undefined;
    return Math.max(last || 0, attempted?.failedAt || 0, attempted?.pending?.startedAt || 0);
  }), sessions.length).map(index => sessions[index]) : sessions;
  const browserQueue: Promise<PlatformSyncResult>[] = [];
  const tasks = scheduled.flatMap(({ platform, session }) => {
    if (platform === "pinduoduo" && mode === "manual") void refreshPddNickname(session.generation);
    if (platform === "cainiao" && mode === "manual" && session.cainiaoLabelKind !== "nickname" &&
      !cainiaoProfileInFlight.has(session.generation)) {
      cainiaoProfileInFlight.add(session.generation);
      void readCainiaoProfileNickname(session).then((nickname) => {
        if (nickname) saveCainiaoNickname(session.generation, nickname);
        writeDiagnostic("platform.cainiao.profile", { result: nickname ? "found" : "unavailable" }, "info");
      }).catch(() => {
        writeDiagnostic("platform.cainiao.profile", { result: "unavailable" }, "info");
      }).finally(() => cainiaoProfileInFlight.delete(session.generation));
    }
    const current = inFlight.get(platform);
    const running = current?.generation === session.generation ? current : undefined;
    if (background && running) return [];
    const fullCainiao = platform === "cainiao" && mode === "manual" && !only;
    if (fullCainiao && running?.cainiao?.reading) {
      running.cainiao.limit = CAINIAO_MANUAL_PAGES;
    }
    if (running && (!fullCainiao || running.cainiao?.limit === CAINIAO_MANUAL_PAGES)) {
      if (mode === "observe") running.recheck = true;
      const task = mode === "manual" ? running.task : running.task.then((outcome) => ({ ...outcome, added: 0 }));
      return [{ platform, task, sender: running.sender }];
    }
    const initial = snapshot ??= readSnapshot();
    const plan = (active: PlatformSession, input: typeof initial) =>
      scopeFor(platform, active, input.visible, mode, input.state.pickupCodeRecords, input.state.shipments, input.fieldsFor, retries);
    const initialScope = running ? undefined : plan(session, initial);
    const attempt = initialScope?.periodic ? reservePeriodic(platform, session.generation, Date.now()) : undefined;
    if (initialScope?.periodic && !attempt) return [];
    const foreground = !background && initialScope?.regular ? readPeriodicRetries()[platform] : undefined;
    // Finish each provider before publishing progress. A later system stop must not
    // turn an ordinary provider failure into an interrupted attempt.
    const settle = (failed: boolean) => {
      if (!attempt) {
        if (!failed && foreground?.pending && foreground.generation === session.generation) {
          settlePeriodic(platform, foreground);
        }
        return;
      }
      if (!background?.isCurrent() || !currentPlatformSession(platform, session.generation)) return;
      if (!failed) return settlePeriodic(platform, attempt);
      const lastSuccess = platform === "pinduoduo" ? session.lastDiscoveryAtMs : session.syncedAtMs;
      const prior = attempt.failedAt > (lastSuccess || 0) ? attempt.streak : 0;
      const result = { generation: session.generation, failedAt: Date.now(), streak: Math.min(4, prior + 1) };
      settlePeriodic(platform, attempt, result);
      failures.set(platform, result);
    };
    if (initialScope && !initialScope.recipients && !initialScope.regular && !initialScope.goods && !initialScope.stations) return [];
    const userInitiated = mode !== "observe";
    const finish = beginDiagnosticOperation("platform.parcel_sync", {
      sourceProvider: platform, trigger: background ? "background" : mode, stage: "platform_parcel_sync",
    });
    const note: PlatformSyncProgressNote = { stage: "platform_parcel_sync" };
    const sender: SenderStage = { started: false, listeners: new Set() };
    const cainiao = platform === "cainiao" ? running?.cainiao ?? {
      nextPage: 1, limit: 1, reading: true, stationsRead: false, senderRead: false,
    } : undefined;
    if (fullCainiao && cainiao) cainiao.limit = CAINIAO_MANUAL_PAGES;
    const onSenderStage = () => {
      sender.started = true;
      for (const listener of sender.listeners) listener();
    };
    const run = async (child?: PlatformBackgroundRun) => {
      let input = initial;
      let active = session;
      let previous: PlatformSyncResult | undefined;
      if (running) {
        previous = await running.task.catch(() => undefined);
        const currentSession = currentPlatformSession(platform, session.generation);
        if (!currentSession || !projectionSceneActive()) throw new PlatformWireError("changed");
        active = currentSession;
        input = readSnapshot();
      }
      const result = await syncPlatform(platform, active, initialScope ?? plan(active, input), publish,
        input.state, input.visible, onSenderStage, note, mode, cainiao, child);
      return previous?.changed ? { ...result, changed: true } : result;
    };
    // PDD tries a direct read before entering the web queue. Reserve its turn before that await.
    const browser = !!background && !!initialScope?.regular && (platform === "pinduoduo" || platform === "jingdong");
    const prior = browser && background.widgetTimeline ? browserQueue[0] : undefined;
    const first = browser && !browserQueue.length;
    const work = background ? Promise.resolve().then(async () => {
      if (prior) await prior.catch(() => undefined);
      return runBackgroundPlatform(background, first && browserQueue.length > 1, run);
    }) : run();
    if (browser) browserQueue.push(work);
    const task = work.then(result => {
      // D116: an automatic round of any platform, Cainiao included, writes its end when it changed something or
      // failed in part; an unchanged automatic round closes without a line. A partial round names its failed stage.
      settle(result.partial);
      if (userInitiated || result.partial || result.changed || result.added > 0) {
        finish(result.partial ? "partial" : "succeeded", {
          succeeded: result.added, changed: result.changed,
          ...(result.pddOrderCount !== undefined ? { records: result.pddOrderCount } : {}),
          ...(result.partial && note.failedStage ? { stage: note.failedStage, ...diagnosticErrorDetails(note.failure) } : {}),
        }, result.partial ? "warning" : "info");
      } else finish.discard();
      return result;
    }, error => {
      // The child browser budget can expire before its parent. Keep the precommitted retry.
      if (!(error instanceof OperationTimeoutError || error instanceof PlatformWireError && error.reason === "changed")) {
        settle(true);
      }
      const failedStage = note.failedStage || note.stage;
      if (error && typeof error === "object") failedErrorStage.set(error, failedStage);
      if (error instanceof PlatformWireError && error.reason === "changed") {
        if (userInitiated) finish("cancelled");
        else finish.discard();
      } else {
        finish(error instanceof PlatformWireError ? error.reason : "failed", {
          stage: failedStage, ...diagnosticErrorDetails(note.failure ?? error),
        }, "warning");
      }
      throw error;
    }).finally(() => {
      const slot = inFlight.get(platform);
      if (slot?.task !== task) return;
      inFlight.delete(platform);
      if (slot.recheck) void refreshPlatformParcels(publish, "observe", platform).catch(() => {
        writeDiagnostic("platform.sync.unavailable", {}, "warning");
      });
    });
    inFlight.set(platform, { generation: session.generation, task, recheck: running?.recheck ?? false, sender, cainiao });
    return [{ platform, task, sender }];
  });
  const results = await Promise.allSettled(tasks.map(({ platform, task, sender }) => {
    onProgress?.(platform, true);
    const senderStarted = () => onProgress?.(platform, true, "sender");
    if (sender.started) senderStarted();
    else sender.listeners.add(senderStarted);
    return task.finally(() => {
      sender.listeners.delete(senderStarted);
      onProgress?.(platform, false);
    });
  }));
  const meta: PlatformRefreshMeta = refreshResultMeta.get(summary) ?? {};
  for (const [index, result] of results.entries()) {
    const { platform } = tasks[index];
    if (result.status === "fulfilled") {
      summary.succeeded++;
      summary.added += result.value.added;
      if (result.value.changed || result.value.added) summary.changed = true;
      if (result.value.pddOrderCount === 0 && !result.value.partial) summary.pddOrdersEmpty = true;
      if (result.value.cainiaoSenderOnly) meta.cainiaoSenderOnly = true;
      if (result.value.partial) {
        if (result.value.failedStage) meta.failedStage = result.value.failedStage;
        if (result.value.wireReason) meta.wireReason = result.value.wireReason;
        summary.issues.push({ platform, reason: "partial" });
      }
    } else {
      const wireReason = result.reason instanceof PlatformWireError ? result.reason.reason : undefined;
      const expired = wireReason === "expired";
      const failedStage = result.reason && typeof result.reason === "object" ? failedErrorStage.get(result.reason) : undefined;
      if (failedStage) meta.failedStage = failedStage;
      if (wireReason) meta.wireReason = wireReason;
      summary.issues.push({ platform, reason: expired ? "expired" : "failed" });
    }
  }
  summary.failed = summary.issues.length;
  if (failures.size && background?.isCurrent() && summary.failed < tasks.length) {
    // Only rounds where every provider failed count toward exponential backoff.
    for (const [platform, failure] of failures) settlePeriodic(platform, failure, { ...failure, streak: 0 });
  }
  if (only || meta.failedStage || meta.wireReason || meta.cainiaoSenderOnly) {
    refreshResultMeta.set(summary, meta);
  }
  return summary;
}

function singlePlatformRefreshMessage(
  only: ExpressPlatform,
  result: PlatformRefreshResult,
  meta?: PlatformRefreshMeta,
): string {
  const issue = result.issues[0];
  if (issue) {
    if (only === "pinduoduo") {
      if (result.added > 0) return platformSyncIncompleteAddedToast(result.added);
      if (issue.reason === "expired") return EXPRESS_TOAST_COPY.pddLoginExpired;
      if (meta?.failedStage === "pdd_orders" || issue.reason === "partial") return EXPRESS_TOAST_COPY.pddOrdersUnread;
      return EXPRESS_TOAST_COPY.platformSyncFailed;
    }
    if (only === "cainiao") {
      if (issue.reason === "expired") return EXPRESS_TOAST_COPY.cainiaoLoginExpired;
      if (meta?.wireReason === "verification") {
        return issue.reason === "partial"
          ? "包裹已读取，部分信息需在淘宝完成安全验证后更新"
          : "淘宝需要安全验证，请在官方页面验证后重试";
      }
      if (issue.reason === "partial") {
        return meta?.failedStage === "cainiao_sender"
          ? EXPRESS_TOAST_COPY.cainiaoSenderPartial
          : EXPRESS_TOAST_COPY.cainiaoRecipientPartial;
      }
      return meta?.failedStage === "cainiao_sender"
        ? EXPRESS_TOAST_COPY.cainiaoSenderUnavailable
        : EXPRESS_TOAST_COPY.platformSyncFailed;
    }
    if (only === "jingdong") {
      if (issue.reason === "expired") return EXPRESS_TOAST_COPY.jdLoginExpired;
      if (issue.reason === "partial") return EXPRESS_TOAST_COPY.jdSyncPartial;
      if (meta?.wireReason === "verification") return EXPRESS_TOAST_COPY.jdVerifyRequired;
      if (meta?.wireReason === "limited") return EXPRESS_TOAST_COPY.jdReadLimited;
      if (meta?.wireReason === "no_order_data") return EXPRESS_TOAST_COPY.jdOrderReadFailed;
      return EXPRESS_TOAST_COPY.jdSyncFailed;
    }
    if (issue.reason === "expired") return EXPRESS_TOAST_COPY.fengchaoReverifyRequired;
    return EXPRESS_TOAST_COPY.platformSyncFailed;
  }
  if (!result.succeeded) return EXPRESS_TOAST_COPY.platformSyncNoAccounts;
  if (only === "pinduoduo") {
    if (result.pddOrdersEmpty) return EXPRESS_TOAST_COPY.pddSyncEmpty;
    return result.added ? platformSyncAddedToast(result.added) : EXPRESS_TOAST_COPY.platformSyncDone;
  }
  if (only === "cainiao") {
    return meta?.cainiaoSenderOnly ? EXPRESS_TOAST_COPY.cainiaoSenderSynced : EXPRESS_TOAST_COPY.cainiaoRecipientSynced;
  }
  if (only === "jingdong") return EXPRESS_TOAST_COPY.jdSyncDone;
  return EXPRESS_TOAST_COPY.fengchaoSynced;
}

export function platformRefreshMessage(result: PlatformRefreshResult): string {
  const meta = refreshResultMeta.get(result);
  const only = meta?.only ?? result.only;
  if (only) return singlePlatformRefreshMessage(only, result, meta);
  if (result.issues.length) {
    const needsVerification = (issue: PlatformRefreshResult["issues"][number]) =>
      issue.reason === "expired" && issue.platform === "fengchao";
    const affected = (reason: PlatformRefreshResult["issues"][number]["reason"]) => result.issues
      .filter(issue => issue.reason === reason && !needsVerification(issue))
      .map(issue => PLATFORM_NAMES[issue.platform]).join("、");
    const expired = affected("expired");
    const reverifyFengchao = result.issues.some(needsVerification);
    const partial = affected("partial");
    const failed = affected("failed");
    const prefix = result.added ? platformSyncAddedToast(result.added)
      : result.succeeded ? EXPRESS_TOAST_COPY.platformSyncPartialPrefix : "";
    return [
      prefix,
      expired && platformSyncReloginRequiredToast(expired),
      reverifyFengchao && EXPRESS_TOAST_COPY.fengchaoReverifyRequired,
      partial && platformSyncIncompleteToast(partial),
      failed && platformSyncUnsuccessfulToast(failed),
    ].filter(Boolean).join(" · ");
  }
  if (!result.succeeded) return EXPRESS_TOAST_COPY.platformSyncNoAccounts;
  if (result.added) return platformSyncAddedToast(result.added);
  if (result.succeeded === 1 && result.pddOrdersEmpty) return EXPRESS_TOAST_COPY.pddSyncEmpty;
  return EXPRESS_TOAST_COPY.platformSyncDone;
}

export function pickupCabinetActions(cards: readonly ParcelActivityContent[]): ReadonlySet<ParcelActivityContent> {
  const candidates = cards.filter(card => card.platform === "fengchao");
  if (!candidates.length) return new Set();
  const session = platformSession("fengchao");
  return new Set(candidates.filter(card => cabinetForCard(session, card)));
}

const opening = new Set<string>();

export async function performPickupAction(card: ParcelActivityContent, openCabinet: boolean, publish: (state: AppState) => void) {
  if (!openCabinet) {
    const finish = beginDiagnosticOperation("pickup.action", { stage: "commit", trigger: card.kind ?? "pickup" });
    try {
      const next = completeCurrentParcelCard(card);
      const target = card.target;
      const independent = target && "recordId" in target;
      const expired = independent && card.kind === "handoff" &&
        !next.pickupCodeRecords?.find((record) => record.id === target.recordId)?.completedAtMs;
      finish(expired ? "expired" : "committed");
      publish(next);
      if (!independent) return EXPRESS_TOAST_COPY.signed;
      if (card.kind !== "handoff") return "已取件";
      return expired ? EXPRESS_TOAST_COPY.handoffExpired : EXPRESS_TOAST_COPY.handoffCompleted;
    } catch (error) {
      if (error instanceof ShipmentLifecycleChangedError) finish("stale");
      else finish("failed", {}, "warning");
      throw error;
    }
  }
  const finish = beginDiagnosticOperation("platform.cabinet", { sourceProvider: "fengchao", stage: "cabinet_open" });
  const key = parcelCardKey(card);
  if (opening.has(key)) {
    finish("busy");
    return "正在请求开柜，请稍候";
  }
  const session = platformSession("fengchao");
  const cabinet = cabinetForCard(session, card);
  if (!session || !cabinet || !key) {
    finish("unavailable");
    return "柜件状态已变更，请刷新后重试";
  }
  opening.add(key);
  try {
    const label = formatCjkSpacing([cabinet.cabinetName, cabinet.location].filter(Boolean).join(" · "));
    const confirmed = await Dialog.confirm({
      title: "确认开柜",
      message: `${label ? `即将打开「${label}」。` : "即将打开当前丰巢格口。"}\n\n注意：请到达柜机前再开门，以免格口打开后未及时取件，造成快件丢失。`,
      cancelLabel: "取消",
      confirmLabel: "开柜",
    });
    if (!confirmed) {
      finish("cancelled");
      return "";
    }
    const active = currentPlatformSession("fengchao", session.generation);
    const state = loadState();
    const current = activePickupCards(visibleShipments(state), state.pickupCodeRecords)
      .find((item) => parcelCardKey(item) === key && item.code === card.code);
    if (!current || !active || JSON.stringify(cabinetForCard(active, current)) !== JSON.stringify(cabinet)) {
      finish("changed");
      return "柜件状态已变更，请刷新后重试";
    }
    const outcome = await requestCabinetOpening(active, cabinet);
    if (outcome === "opened") {
      finish("accepted");
      return "柜门已开启";
    }
    if (outcome === "expired") {
      finish("expired", {}, "warning");
      return EXPRESS_TOAST_COPY.fengchaoLoginExpired;
    }
    if (outcome === "unconfirmed") {
      finish("unconfirmed", {}, "warning");
      return "暂未确认柜门开启，请查看柜机";
    }
    finish("failed", {}, "warning");
    return "开柜失败，请在柜机输入取件码";
  } catch (error) {
    if (error instanceof PlatformWireError && error.reason === "changed") {
      finish("changed");
      return "柜件状态已变更，请刷新后重试";
    }
    finish("failed", {}, "warning");
    return "开柜失败，请在柜机输入取件码";
  } finally {
    opening.delete(key);
  }
}

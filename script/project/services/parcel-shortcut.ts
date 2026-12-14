import { Notification, Path, Script } from "scripting";
import type { AppState, Shipment, StandaloneParcelPickup } from "../models";
import { backgroundHostBootstrap } from "./background-refresh";
import { canonicalCarrierName } from "./carrier-presentation";
import { formatCjkSpacing } from "./cjk-spacing";
import { deadlineAfter } from "./deadline";
import { EXPRESS_TOAST_COPY } from "./express-toast-copy";
import { foldPickupCodeWidth } from "./fengchao-account";
import { needsManualPhoneTail } from "./jt-h5";
import { beginDiagnosticOperation, diagnosticErrorDetails, flushDiagnostics, writeDiagnostic } from "./logger";
import { detectManualCarrier } from "./manual-query";
import { shipmentNotificationPresentation } from "./notification-events";
import { scheduleShipmentNotification } from "./notifications";
import { normalizeRecognizedPickupCode, pickupPlatformFromText, type ParcelLookup } from "./parcel-code-ocr";
import { linkedPickupIdentity } from "./parcel-cloud-pickup";
import { parcelDetailRecordId } from "./parcel-cloud-sync";
import { independentPickupContent, parcelActivityContent, type ParcelActivityTarget } from "./parcel-pickup";
import { parcelCardArtwork } from "./parcel-card-appearance";
import { isParcelWaybill } from "./parcel-waybill-ocr";
import { displayWaybill, selectShipmentTimeline } from "./shipment-policy";
import { SMS_SHORTCUT_KIND } from "./shortcut-capture";
import { listHeadline, normalizeWaybill } from "./status";
import { insertRecognizedParcelCode, loadState, privateHash, saveRecognizedShipmentPickup, visibleShipments } from "./storage";
import { smsReceiptDay } from "./sms-pickup-identity";
import { commitManualShipmentPreview, continueManualShipmentPreview, queryManualShipmentPreview } from "./sync";
import { MANUAL_QUERY_BUDGET_MS } from "./sync/shared";
import { manualQueryFailureToast } from "./ui-feedback";

export const PARCEL_SHORTCUT_PARAMETER = "parcelDraft";
export const PARCEL_SHORTCUT_RECORD_PARAMETER = "parcelCodeRecord";
export const MEAL_SHORTCUT_RECORD_PARAMETER = "mealPickupRecord";

export function saveSmsPickupFromIntent(value: Record<string, unknown>, capturedAtMs: number):
  { added: true; record: StandaloneParcelPickup } | { added: false; record?: StandaloneParcelPickup } | undefined {
  const { kind, station, pickupCode, pickupLocation } = value;
  if (kind !== SMS_SHORTCUT_KIND ||
      typeof pickupCode !== "string" || pickupCode.trim() !== pickupCode ||
      !normalizeRecognizedPickupCode(foldPickupCodeWidth(pickupCode).replace(/[—_]/g, "-")) ||
      typeof pickupLocation !== "string") return;
  const locationName = pickupLocation.trim();
  if (!locationName || locationName.length > 512 || /[\u0000-\u001f\u007f]/.test(locationName + pickupCode)) return;
  const sender = typeof station === "string" && !/[\u0000-\u001f\u007f]/.test(station) ? station.trim() : "";
  const platform = pickupPlatformFromText([sender]);
  const receiptDay = smsReceiptDay(capturedAtMs);
  const id = "sms:" + privateHash(JSON.stringify([receiptDay, sender, pickupCode, locationName]));
  const record: StandaloneParcelPickup = {
    kind: "pickup", id, code: pickupCode, locationName, capturedAtMs,
    ...(platform ? { platform } : sender ? { smsStationName: sender } : {}),
  };
  const { record: saved, added } = insertRecognizedParcelCode(record, capturedAtMs);
  if (saved?.kind === "pickup") return { record: saved, added };
  if (!added) return { added: false };
}

export type ParcelShortcutLookup = ParcelLookup & { draftToken?: string; openOnTap?: boolean };

type ScreenShortcutShipment = { shipment: Shipment; added: boolean };
type ScreenShortcutQueryResult = ScreenShortcutShipment | { shipment: null; needsPhoneTail: boolean };
type PresentPickup = (targets: readonly ParcelActivityTarget[]) => Promise<boolean>;

const SCREEN_DRAFT_MAX_AGE_MS = 5 * 60 * 1000;
const SHORTCUT_NOTIFICATION_BUDGET_MS = 10_000;
const DRAFT_FILE = /^(?:(?:draft|screen|sms)-)?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.txt$/i;

function isPendingDraft(token: string): boolean {
  return token.startsWith("draft-") || token.startsWith("screen-") || token.startsWith("sms-");
}

export function preferShortcutLookup(current: ParcelShortcutLookup | undefined, next: ParcelShortcutLookup | undefined) {
  // A screen recovery draft must not keep a later SMS from its existing confirmation flow.
  if (!current || current.openOnTap && next?.draftToken !== current.draftToken) return next;
  return current;
}

function inbox(): string {
  return Path.join(FileManager.appGroupDocumentsDirectory, "pipi-deliveries", "shortcut-inbox");
}

function removeDraft(path: string): void {
  try {
    FileManager.removeSync(path);
  } catch {
    // Other hosts may already have consumed the file.
  }
}

function parseLookup(value: string): ParcelLookup | undefined {
  const lookup: Partial<ParcelLookup> = JSON.parse(value);
  if (!lookup || typeof lookup.waybill !== "string" || !isParcelWaybill(lookup.waybill) ||
      typeof lookup.capturedAtMs !== "number" || !Number.isSafeInteger(lookup.capturedAtMs) ||
      lookup.capturedAtMs <= 0) return undefined;
  const pickup = lookup.pickup;
  const code = typeof pickup?.code === "string" ? normalizeRecognizedPickupCode(pickup.code) : "";
  const locationName = typeof pickup?.locationName === "string" ? pickup.locationName : undefined;
  return { waybill: lookup.waybill, capturedAtMs: lookup.capturedAtMs, ...(code ? { pickup: { code, locationName } } : {}) };
}

export function stageShortcutLookup(lookup: ParcelLookup, origin: "draft" | "screen" = "draft"): string {
  if (!isParcelWaybill(lookup.waybill)) throw new Error("Invalid parcel shortcut draft");
  const directory = inbox();
  FileManager.createDirectorySync(directory, true);
  const token = `${origin}-${UUID.string()}.txt`;
  const path = Path.join(directory, token);
  const writing = path + ".writing";
  try {
    FileManager.writeAsStringSync(writing, JSON.stringify(lookup));
    FileManager.renameSync(writing, path);
  } finally {
    removeDraft(writing);
  }
  return token;
}

export function discardShortcutDraft(token: string): void {
  if (DRAFT_FILE.test(token)) removeDraft(Path.join(inbox(), token));
}

export function takeScreenShortcutLookup(parameters: Readonly<Record<string, unknown>>): ParcelShortcutLookup | undefined {
  const token = parameters[PARCEL_SHORTCUT_PARAMETER];
  if (typeof token !== "string" || isPendingDraft(token) || !DRAFT_FILE.test(token)) return undefined;
  const path = Path.join(inbox(), token);
  const claimed = path + ".claimed";
  try {
    // The same-directory move claims the draft before another script host can read it.
    FileManager.renameSync(path, claimed);
  } catch {
    return undefined;
  }
  try {
    const capturedAtMs = FileManager.statSync(claimed).modificationDate;
    if (Date.now() - capturedAtMs > SCREEN_DRAFT_MAX_AGE_MS) return undefined;
    const content = FileManager.readAsStringSync(claimed);
    return isParcelWaybill(content) ? { waybill: content, capturedAtMs } : parseLookup(content);
  } catch {
    return undefined;
  } finally {
    removeDraft(claimed);
  }
}

export function nextShortcutLookup(): ParcelShortcutLookup | undefined {
  const directory = inbox();
  let paths: string[];
  try {
    if (!FileManager.existsSync(directory)) return undefined;
    paths = FileManager.readDirectorySync(directory);
  } catch {
    return undefined;
  }
  let next: ParcelShortcutLookup | undefined;
  for (const path of paths) {
    const token = Path.basename(path);
    const file = Path.join(directory, token);
    if (!isPendingDraft(token)) {
      if (!DRAFT_FILE.test(token.replace(/\.(?:claimed|writing)$/, ""))) continue;
      try {
        // Only older foreground Shortcut versions wrote expiring, unprefixed tokens.
        if (Date.now() - FileManager.statSync(file).modificationDate > SCREEN_DRAFT_MAX_AGE_MS) removeDraft(file);
      } catch {
        // A foreground launch may have claimed it while listing the directory.
      }
      continue;
    }
    if (!DRAFT_FILE.test(token)) continue;
    try {
      const lookup = parseLookup(FileManager.readAsStringSync(file));
      if (!lookup) continue;
      const openOnTap = token.startsWith("screen-");
      if (!next || (next.openOnTap && !openOnTap) ||
          (Boolean(next.openOnTap) === openOnTap && lookup.capturedAtMs < next.capturedAtMs)) {
        next = { ...lookup, draftToken: token, ...(openOnTap ? { openOnTap: true } : {}) };
      }
    } catch {
      // Another host can acknowledge a draft while this one is enumerating.
    }
  }
  return next;
}

export function readScreenShortcutLookup(token: unknown): ParcelLookup | undefined {
  if (typeof token !== "string" || !token.startsWith("screen-") || !DRAFT_FILE.test(token)) return undefined;
  try {
    return parseLookup(FileManager.readAsStringSync(Path.join(inbox(), token)));
  } catch {
    return undefined;
  }
}

export async function queryScreenShortcut(lookup: ParcelLookup, phoneTail?: string): Promise<ScreenShortcutQueryResult> {
  const waybill = normalizeWaybill(lookup.waybill);
  const find = (state: AppState) => visibleShipments(state).find(shipment => displayWaybill(shipment) === waybill);
  backgroundHostBootstrap();
  const base = loadState();
  const existing = find(base);
  if (existing) {
    const shipment = lookup.pickup ? find(saveRecognizedShipmentPickup(existing, lookup)) || existing : existing;
    return { shipment, added: false };
  }

  const deadlineAtMs = deadlineAfter(MANUAL_QUERY_BUDGET_MS);
  const savedTail = base.pendingQueries.find(pending => pending.source === base.activeSource &&
    normalizeWaybill(pending.waybill) === waybill)?.phoneTail;
  const queryTail = phoneTail ?? savedTail;
  const presentation = await detectManualCarrier(waybill, { deadlineAtMs }).catch(() => null);
  const preview = await queryManualShipmentPreview({ waybill, phoneTail: queryTail, presentation, deadlineAtMs });
  let state = commitManualShipmentPreview(preview, Date.now(), lookup);
  let needsPhoneTail = !queryTail && presentation?.requiresPhoneTail === true;
  if (preview.roundComplete === false && preview.pending && preview.shipment) {
    const round = await continueManualShipmentPreview(preview, { backgroundHostSafe: true, deadlineAtMs, lookup });
    state = round.state;
    needsPhoneTail ||= round.expressToast === "manualPhoneTailRequired";
  }
  const shipment = find(state);
  return shipment ? { shipment, added: preview.commitBase?.shipment === null } : { shipment: null, needsPhoneTail };
}

async function sendScreenNotification(send: (deadlineAtMs: number) => Promise<boolean>): Promise<boolean> {
  let failure: unknown;
  try {
    if (await send(deadlineAfter(SHORTCUT_NOTIFICATION_BUDGET_MS))) {
      // D122: a delivered Shortcut notification (a saved pickup code included) is recorded with its layer.
      try { writeDiagnostic("shortcut.notification.completed", { pushOrigin: "app_local", result: "scheduled" }); }
      catch { /* Diagnostics are optional. */ }
      return true;
    }
  } catch (error) {
    // The result is still available to the caller if the notification cannot be queued.
    failure = error;
  }
  try {
    writeDiagnostic("shortcut.notification.failed", {
      pushOrigin: "app_local", result: failure === undefined ? "rejected" : "failed",
      ...(failure === undefined ? {} : diagnosticErrorDetails(failure)),
    }, "warning");
  } catch { /* Diagnostics are optional. */ }
  return false;
}

export function scheduleScreenShortcutStatus(message: string, phoneTailDraft?: string): Promise<boolean> {
  const formatted = formatCjkSpacing(message);
  // After recognition resumes in the background intent, only the native notification request can run without a script timer.
  return sendScreenNotification(() => Notification.schedule({
    title: "截屏识别",
    body: formatted,
    tapAction: "none",
    ...(phoneTailDraft ? { customUI: true, userInfo: { screenShortcutDraft: phoneTailDraft } } : {}),
  }));
}

export async function notifyScreenShortcutStatus(message: string, phoneTailDraft?: string): Promise<string> {
  await scheduleScreenShortcutStatus(message, phoneTailDraft);
  return formatCjkSpacing(message);
}

export async function notifyScreenPickupSaved({ name, code, details, iconPath, parameters }: {
  name?: string; code?: string; details: readonly (string | undefined)[]; iconPath?: string;
  parameters: Record<string, string>;
}): Promise<string> {
  const formattedName = name?.trim() ? formatCjkSpacing(name.trim()) : "";
  const title = [["已添加", formattedName].filter(Boolean).join(" "), code?.trim()].filter(Boolean).join(" · ");
  return notifyScreenRecognition({ title, details, iconPath, parameters });
}

export async function notifyScreenRecognition({ title, details, iconPath, parameters }: {
  title: string; details: readonly (string | undefined)[]; iconPath?: string;
  parameters?: Record<string, string>;
}): Promise<string> {
  const body = details.map(value => value?.trim() ? formatCjkSpacing(value.trim()) : "").filter(Boolean).join("\n");
  await sendScreenNotification(() => Notification.schedule({
    title,
    body,
    iconImageData: iconPath ? Data.fromFile(Path.join(Script.directory, "assets", iconPath)) : null,
    tapAction: parameters ? { type: "openURL", url: Script.createRunSingleURLScheme(Script.name, parameters) } : "none",
  }));
  return [title, body].filter(Boolean).join("\n");
}

async function notifyScreenShipment(
  { shipment, added }: ScreenShortcutShipment,
  pickup?: { code: string; present: PresentPickup },
): Promise<string> {
  const card = pickup && parcelActivityContent(shipment);
  const target = card?.code === pickup?.code ? card?.target : undefined;
  const latest = listHeadline(selectShipmentTimeline(shipment), true);
  if (target && card && pickup) {
    const { iconName } = shipmentNotificationPresentation(shipment);
    const message = await notifyScreenPickupSaved({
      name: canonicalCarrierName(shipment.identity.companyName), code: card.code,
      details: [shipment.note, card.location, latest?.detail],
      iconPath: iconName ? `couriers/${iconName}.png` : undefined,
      parameters: { shipment: shipment.identity.id },
    });
    await pickup.present([target]);
    return message;
  }
  if (!latest) return notifyScreenShortcutStatus(EXPRESS_TOAST_COPY.manualQueryNoTrack);
  const event = shipmentNotificationPresentation(shipment);
  const title = added ? `已添加 ${event.title}` : event.title;
  const body = latest.detail;
  await sendScreenNotification(deadlineAtMs => scheduleShipmentNotification({ ...event, title, body }, deadlineAtMs));
  return `${formatCjkSpacing(title)}\n${formatCjkSpacing(body)}`;
}

export async function submitScreenShortcut(lookup: ParcelLookup, presentPickup: PresentPickup): Promise<string> {
  if (lookup.pickup) {
    const linkedKey = linkedPickupIdentity({ waybill: lookup.waybill, code: lookup.pickup.code });
    const { state, record } = insertRecognizedParcelCode({
      id: linkedKey ? parcelDetailRecordId("parcel-pickup-link:", linkedKey) : UUID.string(),
      kind: "pickup", waybill: lookup.waybill, capturedAtMs: lookup.capturedAtMs, ...lookup.pickup,
    }, Date.now());
    const owner = visibleShipments(state).find(row =>
      row.pickup && (linkedKey
        ? linkedPickupIdentity(row.pickup) === linkedKey
        : row.pickup.waybill === lookup.waybill && row.pickup.code === lookup.pickup?.code) &&
      parcelActivityContent(row));
    if (!record && owner?.pickup) return notifyScreenShipment({ shipment: owner, added: false }, { code: owner.pickup.code, present: presentPickup });
    const card = record && independentPickupContent(record);
    if (!record || !card?.target) return notifyScreenShortcutStatus("取件码已记录。");
    const message = await notifyScreenPickupSaved({
      name: card.title, code: card.code, details: [card.location],
      iconPath: parcelCardArtwork(card).mark?.path,
      parameters: { [PARCEL_SHORTCUT_RECORD_PARAMETER]: record.id },
    });
    await presentPickup([card.target]);
    return message;
  }
  const finish = beginDiagnosticOperation("shortcut.query", { stage: "manual_query" });
  let needsPhoneTail = false;
  let queryFailed = false;
  let message: string = EXPRESS_TOAST_COPY.manualQueryNoTrack;
  try {
    const result = await queryScreenShortcut(lookup);
    if (result.shipment) {
      finish("committed", { records: 1 });
      return notifyScreenShipment(result);
    }
    needsPhoneTail = result.needsPhoneTail;
  } catch (error) {
    needsPhoneTail = needsManualPhoneTail(error);
    queryFailed = !needsPhoneTail;
    message = manualQueryFailureToast(error);
  }
  let token: string;
  try { token = stageShortcutLookup(lookup, "screen"); }
  catch (error) {
    finish("failed", { stage: "commit" }, "warning");
    throw error;
  }
  finish(needsPhoneTail ? "awaiting_phone_tail" : queryFailed ? "failed" : "no_result", {},
    queryFailed ? "warning" : "info");
  return needsPhoneTail ? notifyScreenShortcutStatus("请长按通知，输入手机号后 4 位。", token) :
    notifyScreenShortcutStatus(message);
}

/**
 * The notification's phone-tail reply. A pickup code recognized with the waybill is saved and presented as on the
 * direct path (G-MED-18), so `presentPickup` is the same Live Activity owner submitScreenShortcut receives.
 */
export async function submitScreenShortcutPhoneTail(token: string, phoneTail: string, presentPickup?: PresentPickup): Promise<{
  done: boolean; message: string;
}> {
  if (!/^\d{4}$/.test(phoneTail)) return { done: false, message: "请输入 4 位手机尾号" };
  const lookup = readScreenShortcutLookup(token);
  if (!lookup) return { done: true, message: "此运单已处理。" };
  // D120: the reply ends with its result (committed, phone_tail_rejected, no_result or failed); the start is merged into
  // it (D4) and the tail itself is never written.
  const finish = beginDiagnosticOperation("shortcut.phone_tail", { stage: "manual_query" });
  try {
    const result = await queryScreenShortcut(lookup, phoneTail);
    if (!result.shipment) {
      finish(result.needsPhoneTail ? "phone_tail_rejected" : "no_result");
      return { done: false, message: result.needsPhoneTail
        ? EXPRESS_TOAST_COPY.manualPhoneTailRequired : EXPRESS_TOAST_COPY.manualQueryNoTrack };
    }
    discardShortcutDraft(token);
    finish("committed", { records: 1 });
    return { done: true, message: await notifyScreenShipment(result,
      lookup.pickup && presentPickup ? { code: lookup.pickup.code, present: presentPickup } : undefined) };
  } catch (error) {
    const rejected = needsManualPhoneTail(error);
    finish(rejected ? "phone_tail_rejected" : "failed", diagnosticErrorDetails(error), rejected ? "info" : "warning");
    return { done: false, message: rejected
      ? EXPRESS_TOAST_COPY.manualPhoneTailRequired : manualQueryFailureToast(error) };
  } finally {
    try { flushDiagnostics(); } catch { /* Diagnostics are optional. */ }
  }
}

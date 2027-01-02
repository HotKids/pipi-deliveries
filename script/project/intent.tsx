import { Intent, Script } from "scripting";
import type { OnlineMissReason } from "./services/diagnostic-recognition";
import type { PickupCodeRecord } from "./models";
import { refreshIntentMessage } from "./services/refresh-result";
import { enrichPendingCloudShipments, refreshAllShipments } from "./services/sync";
import { backgroundHostBootstrap, backgroundRefreshOptions } from "./services/background-refresh";
import {
  beginDiagnosticOperation, diagnosticErrorDetails, flushDiagnostics, writeDiagnostic, writeRuntimeCapabilities,
} from "./services/logger";
import {
  MEAL_SHORTCUT_RECORD_PARAMETER, notifyScreenPickupSaved, notifyScreenRecognition, notifyScreenShortcutStatus,
  PARCEL_SHORTCUT_RECORD_PARAMETER, saveSmsPickupFromIntent, scheduleScreenShortcutStatus, stageShortcutLookup,
  submitScreenShortcut,
} from "./services/parcel-shortcut";
import { normalizeRecognizedPickupCode, recognizeParcelCodes, type ParcelLookup } from "./services/parcel-code-ocr";
import { retireCompletedParcelActivities, showShortcutPickupActivities } from "./services/parcel-live-activity";
import { parcelCardArtwork } from "./services/parcel-card-appearance";
import { independentPickupContent, PLATFORM_ACCOUNT_NAMES } from "./services/parcel-pickup";
import { isParcelWaybill, parcelImageRows, parcelTextRows, type ParcelRow } from "./services/parcel-waybill-ocr";
import { refreshDueWatchShipments, insertRecognizedParcelCode } from "./services/storage";
import { ensureMealRules, loadCachedMealRules } from "./services/carrier-authority";
import { uniqueVisionCandidates } from "./services/meal/ocr-geometry";
import { prepareOnlineMeal, readLuckinPickupQR, readMealBarcodes, recognizeMealImage, recognizeMealText } from "./services/meal/recognize";
import { currentMeal, currentLuckinDraft, putMealObservations, readMeals, stageLuckinDraft } from "./services/meal/records";
import { mealCredentialScope } from "./services/meal/rules";
import { synchronizeMeals } from "./services/meal/cloud";
import { synchronizeParcelCloudRecords } from "./services/parcel-cloud-sync";
import { normalizeWaybill } from "./services/status";
import { ONLINE_BUDGET_MS, onlineRecognitionIdentity, requestOnlineRecognition } from "./services/recognition/client";
import { captureGeneration, submitCapture } from "./services/capture-relay";
import { takeoutHint, type TakeoutHint } from "./services/takeout-capture";
import { taxiCapture, type TaxiCapture } from "./services/taxi-capture";
import { recognitionOperation } from "./services/recognition/settings";
import {
  LUCKIN_RESCAN, SCREEN_SHORTCUT_INSTALL_URL, SCREEN_SHORTCUT_VERSION,
  SMS_SHORTCUT_KIND, SMS_SHORTCUT_INSTALL_URL, SMS_SHORTCUT_VERSION, shortcutVersion,
} from "./services/shortcut-capture";

function shortcutImagePath(value: string): string | undefined {
  let path = value;
  if (value.startsWith("file://")) {
    try {
      const url = new URL(value);
      if (url.hostname || url.search || url.hash) return undefined;
      path = decodeURIComponent(url.pathname);
    } catch {
      return undefined;
    }
  }
  return path.length > 1 && path.startsWith("/") && !path.startsWith("//") && !path.includes("\0")
    ? path
    : undefined;
}

type ScreenResult = {
  parcel: ReturnType<typeof recognizeParcelCodes>;
  meals?: { ids: string[]; scope: string };
  draft?: true;
  retryLuckinCode?: true;
  recognized?: TakeoutHint | Extract<TaxiCapture, { action: "publish" }>;
  takeout?: "no_subscriber" | "failed";
  taxi?: "ended" | "no_match" | "missing_eta" | "failed";
  cancelled?: true;
};

/** Diagnostics only (D119): how far an image recognition got, and why it stopped early. */
type ScreenNote = {
  flowId?: string;
  stage?: "online_recognition" | "vision_ocr" | "meal_recognition";
  cancelReason?: "settings_saved" | "deadline";
  skipReason?: "no_meal_rules";
};

// The final Shortcut event only reports its last stage.
async function traceRecognition<T>(note: ScreenNote, stage: "vision_ocr" | "meal_recognition",
  read: () => Promise<T>, count: (value: T) => number): Promise<T> {
  const started = Date.now();
  let records: number | undefined;
  let failure: unknown;
  try {
    const value = await read();
    records = count(value);
    return value;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      writeDiagnostic(stage === "vision_ocr" ? "recognition.ocr.completed" : "recognition.meal.completed", {
        flowId: note.flowId, stage, durationMs: Math.max(0, Date.now() - started),
        ...(records === undefined ? { result: "failed", ...diagnosticErrorDetails(failure) }
          : { result: records ? "success" : "empty", records }),
      }, records === undefined ? "warning" : "info");
    } catch { /* A failed diagnostic write must not turn a successful read into a failed Shortcut. */ }
  }
}

async function notifyShortcutMeals(ids: readonly string[], scope: string): Promise<void> {
  if (scope !== mealCredentialScope()) return;
  const saved = readMeals(scope);
  for (const id of ids) {
    const meal = currentMeal(saved, id);
    if (!meal || scope !== mealCredentialScope()) continue;
    await notifyScreenPickupSaved({
      name: meal.brandName, code: meal.code, details: [meal.productName, meal.merchantName],
      iconPath: parcelCardArtwork({ kind: "meal", mealBrandId: meal.brandId }).mark?.path,
      parameters: { [MEAL_SHORTCUT_RECORD_PARAMETER]: id },
    });
  }
  await showShortcutPickupActivities(ids.map(mealId => ({ mealId, mealScope: scope })));
}

function modelParcel(fields: Record<string, unknown>, capturedAtMs: number): ParcelLookup | undefined {
  const waybill = typeof fields.waybill === "string" ? normalizeWaybill(fields.waybill) : "";
  if (!isParcelWaybill(waybill)) return undefined;
  const code = typeof fields.pickupCode === "string" ? normalizeRecognizedPickupCode(fields.pickupCode) : "";
  const locationName = typeof fields.pickupLocation === "string" ? fields.pickupLocation.trim() : "";
  return { waybill, capturedAtMs, ...(code ? { pickup: { code, ...(locationName ? { locationName } : {}) } } : {}) };
}

function cropStatusBarStrip(image: UIImage): UIImage {
  if (!image || typeof image.croppedTo !== "function") return image;
  const width = image.width;
  const height = image.height;
  if (!(width > 0) || !(height > 200) || height <= width) return image;
  let inset = 0;
  try {
    const safeTop = typeof Device !== "undefined" ? Number(Device.safeAreaInsets?.top) || 0 : 0;
    inset = safeTop > 0 ? safeTop : Math.round(height * 0.062);
  } catch {
    inset = Math.round(height * 0.062);
  }
  const cropY = Math.min(Math.max(0, inset), Math.floor(height * 0.12));
  if (!(cropY >= 16 && height - cropY > 100)) return image;
  try {
    return image.croppedTo({ x: 0, y: cropY, width, height: height - cropY }) ?? image;
  } catch {
    return image;
  }
}

async function recognizeShortcutImage(rawImage: UIImage, capturedAtMs: number, automaticRescan: boolean, note: ScreenNote): Promise<ScreenResult> {
  const image = cropStatusBarStrip(rawImage);
  const generation = captureGeneration();
  const operation = recognitionOperation(generation !== null);
  const deadline = capturedAtMs + 45_000;
  const none = { parcel: {} };
  const isCurrent = () => {
    if (!operation.isCurrent()) note.cancelReason = "settings_saved";
    else if (Date.now() >= deadline) note.cancelReason = "deadline";
    else return true;
    return false;
  };
  const scope = mealCredentialScope();
  let barcodes: readonly string[] | undefined;
  let onlineMealFields: Record<string, unknown> | undefined;
  let onlineParcel: ParcelLookup | undefined;
  let onlineRequiresLocalOcr = false;
  let onlineFallbackNotice = "";
  const draft = scope ? currentLuckinDraft(scope, capturedAtMs) : undefined;
  // The installed Shortcut opts in on the first capture and passes only the image on its scheduled follow-up.
  const scheduledFollowUp = draft?.automaticRescan === true && !automaticRescan;
  if (draft) note.stage = "meal_recognition";
  const draftRules = draft ? (scheduledFollowUp ? loadCachedMealRules() : await ensureMealRules()) : undefined;
  if (!isCurrent()) return { ...none, cancelled: true };
  const draftQR = draftRules ? await readLuckinPickupQR(image, draftRules) : undefined;
  if (!isCurrent()) return { ...none, cancelled: true };
  if (scheduledFollowUp && !draftQR) {
    if (!draftRules) note.skipReason = "no_meal_rules";
    return { ...none, retryLuckinCode: true };
  }
  function readVision() {
    return traceRecognition(note, "vision_ocr", recognizeText, value => value.candidates.length);
  }
  function requestText(source: UIImage, recognitionLanguages: string[]) {
    // A background Run Script can resume native QR and Vision work while refusing new JavaScript timers.
    return Vision.recognizeText(source, { recognitionLanguages, recognitionLevel: "accurate", usesLanguageCorrection: false });
  }
  async function readMealRegion(source: UIImage, languages: string[]) {
    if (!isCurrent() || mealCredentialScope() !== scope) return [];
    try {
      const result = await traceRecognition(note, "vision_ocr", () => requestText(source, languages),
        value => value.candidates.length);
      return uniqueVisionCandidates(result.candidates);
    } catch {
      // The first pass already found the order. A failed verification must not discard it.
      return [];
    }
  }
  async function recognizeText() {
    const recognized = await requestText(rawImage, ["zh-Hans", "en"]);
    const width = image.width * image.scale, height = image.height * image.scale;
    // Vision can miss order-page buttons after a crop. Filter its original-image text in the cropped QR image's coordinates.
    const contentFraction = image.height / rawImage.height;
    const observations = uniqueVisionCandidates(recognized.candidates);
    const candidates = contentFraction > 0 && contentFraction < 1 ? observations
      .filter(({ boundingBox: box }) => box.y + box.height <= contentFraction)
      .map(({ content, boundingBox: box }) => ({
        content, boundingBox: { x: box.x, y: box.y / contentFraction, width: box.width, height: box.height / contentFraction },
      })) : observations;
    return { candidates, rows: parcelImageRows(candidates, width, height) };
  }
  async function handoff(capture: TakeoutHint | TaxiCapture, owner: number): Promise<ScreenResult> {
    const result = await submitCapture(capture, capturedAtMs, owner, isCurrent, deadline);
    if (result === "cancelled") return { ...none, cancelled: true };
    if (result === "accepted") {
      if ("action" in capture && capture.action === "cancel") return { ...none, taxi: "ended" };
      return { ...none, recognized: capture };
    }
    if ("action" in capture) return { ...none, taxi: result === "no_match" ? "no_match" : "failed" };
    return { ...none, takeout: result === "no_subscriber" ? "no_subscriber" : "failed" };
  }
  async function completeLuckin(fields: Record<string, unknown>): Promise<ScreenResult | undefined> {
    if (!scope || !draftQR || !draftRules || !draft || !fields.pickupCode) return;
    const result = await recognizeMealImage(image, [], capturedAtMs, draftRules, fields, draftQR);
    if (!isCurrent() || mealCredentialScope() !== scope ||
        currentLuckinDraft(scope, capturedAtMs)?.payload.createdAt !== draft.payload.createdAt) {
      return { ...none, cancelled: true };
    }
    const matches = result.meals.filter(value => value.payload.brandId === "ruixing" &&
      value.payload.code && value.payload.qrPayload === draftQR);
    if (matches.length === 1) return { ...none, meals: { ids: putMealObservations(scope, matches, true), scope } };
  }
  if (scheduledFollowUp && draftQR && draft?.pendingCode) {
    const completed = await completeLuckin({ brand: "瑞幸咖啡", pickupCode: draft.pendingCode });
    if (completed) return completed;
  }
  if (operation.mode === "online") {
    note.stage = "online_recognition";
    const onlineDeadline = Math.min(deadline - 20_000, Date.now() + ONLINE_BUDGET_MS);
    try {
      const result = operation.config ? await requestOnlineRecognition(operation.config, image, onlineDeadline, undefined, "shortcut") : null;
      if (!isCurrent()) return { ...none, cancelled: true };
      let miss: OnlineMissReason = !result ? "empty_result" : "unsupported_family";
      const recordMiss = (reason: OnlineMissReason) => { miss = reason; };
      if (draftQR) {
        if (result) miss = result.family === "pickup" ? "online_deadline" : "luckin_draft_requires_pickup";
        if (result?.family === "pickup" && Date.now() < onlineDeadline) {
          miss = result.fields.pickupCode ? "luckin_draft_mismatch" : "missing_pickup_code";
          const completed = await completeLuckin(result.fields);
          if (completed) return completed;
        }
      } else if (generation !== null && Date.now() < onlineDeadline &&
          (result?.family === "takeout" || result?.family === "taxi")) {
        const rows = parcelTextRows(String(result.fields.pageText ?? ""));
        // Transcribed lines carry reading order only. Never mix evidence from different images.
        const capture = result.family === "takeout" ? takeoutHint(rows, recordMiss) : taxiCapture(rows, capturedAtMs, true, recordMiss);
        if (capture === "missing_eta") miss = "taxi_missing_eta";
        if (capture && capture !== "missing_eta") return handoff(capture, generation);
      } else if (result?.family === "takeout" || result?.family === "taxi") {
        miss = generation === null ? "capture_unavailable" : "online_deadline";
      }
      if (!draftQR && result?.family === "express" && Date.now() < onlineDeadline) {
        onlineParcel = modelParcel(result.fields, capturedAtMs);
        miss = "express_invalid_waybill";
        const evidence = result.fields.parcelCodeText;
        if (typeof evidence === "string" && (!result.fields.waybill || onlineParcel)) {
          const parcel = recognizeParcelCodes(parcelTextRows(evidence), capturedAtMs, onlineParcel);
          const code = normalizeRecognizedPickupCode(String(result.fields.pickupCode ?? ""));
          if (code && parcel.independent?.code === code &&
              (parcel.independent.kind === "handoff" || parcel.independent.waybill === onlineParcel?.waybill)) {
            return { parcel };
          }
          // Mismatched evidence cannot turn a sender code into a recipient lookup.
          if (parcel.lookup?.pickup?.code !== code || !onlineParcel) {
            miss = "express_code_mismatch";
            onlineParcel = undefined;
          }
        }
      } else if (!draftQR && result?.family === "express") {
        miss = "online_deadline";
      }
      if (!draftQR && result?.family === "pickup" && scope && mealCredentialScope() === scope) {
        const rules = await ensureMealRules();
        if (!isCurrent()) return { ...none, cancelled: true };
        if (rules && mealCredentialScope() === scope && Date.now() < onlineDeadline) {
          miss = result.fields.pickupCode ? "pickup_rejected" : "missing_pickup_code";
          const { requiresQr, onlineLuckin, meal } = prepareOnlineMeal(result.fields, capturedAtMs, rules);
          if (requiresQr) {
            onlineMealFields = result.fields;
            if (onlineLuckin && result.fields.pickupCode) {
              barcodes = await readMealBarcodes(image, rules);
              if (!isCurrent() || mealCredentialScope() !== scope) return { ...none, cancelled: true };
              if (barcodes.length) {
                const decoded = recognizeMealText([], image.width * image.scale, image.height * image.scale,
                  capturedAtMs, barcodes, rules, result.fields);
                if (decoded.meals.length === 1 && decoded.meals[0].payload.brandId === "ruixing" &&
                    decoded.meals[0].payload.qrPayload) {
                  return { ...none, meals: { ids: putMealObservations(scope, decoded.meals, true), scope } };
                }
              }
            }
          } else if (meal) {
            const rawBrand = typeof result.fields.brand === "string" ? result.fields.brand.trim() : "";
            onlineMealFields = result.fields;
            onlineRequiresLocalOcr = Boolean(
              rules.parsed && !rawBrand && meal.payload.brandId === rules.parsed.genericBrandId,
            );
          }
        } else {
          miss = !rules ? "no_meal_rules" : Date.now() >= onlineDeadline ? "online_deadline" : "pickup_scope_changed";
        }
      } else if (!draftQR && result?.family === "pickup") {
        miss = scope ? "pickup_scope_changed" : "pickup_scope_unavailable";
      }
      if (!onlineMealFields && !onlineParcel) {
        writeDiagnostic("recognition.online.fallback", operation.config
          ? { ...onlineRecognitionIdentity(operation.config), flowId: note.flowId, result: "no_match",
            onlineFamily: result?.family ?? "none", onlineMissReason: miss,
            ...(result?.family === "pickup" && !String(result.fields.pickupCode ?? "").trim()
              ? { skipReason: "missing_pickup_code" } : {}) }
          : { flowId: note.flowId, result: "configuration" });
        onlineFallbackNotice = operation.config
          ? "在线识别未成功，正在本地识别"
          : "在线识别配置不可用，正在本地识别";
      }
    } catch (error) {
      writeDiagnostic("recognition.online.fallback", {
        ...(operation.config ? onlineRecognitionIdentity(operation.config) : {}), flowId: note.flowId,
        result: "unavailable", ...diagnosticErrorDetails(error),
      });
      onlineFallbackNotice = "在线识别未成功，正在本地识别";
    }
  }
  if (!isCurrent()) return { ...none, cancelled: true };
  if (!scheduledFollowUp && onlineFallbackNotice && typeof scheduleScreenShortcutStatus === "function") {
    try { await scheduleScreenShortcutStatus(onlineFallbackNotice); } catch { /* Best-effort fallback toast */ }
  }
  note.stage = "vision_ocr";
  let vision: Awaited<ReturnType<typeof readVision>>;
  try {
    vision = await readVision();
  } catch (error) {
    if (!isCurrent()) return { ...none, cancelled: true };
    if (onlineParcel) return { parcel: { lookup: onlineParcel } };
    if (onlineRequiresLocalOcr || !onlineMealFields) throw error;
    vision = { candidates: [], rows: [] };
  }
  if (!isCurrent()) return { ...none, cancelled: true };
  const { candidates, rows } = vision;
  if (generation !== null && !draftQR && !scheduledFollowUp && !onlineMealFields && !onlineParcel) {
    const delivery = takeoutHint(rows);
    // A cropped pickup without a visible code label still belongs to the meal flow.
    const cached = delivery && scope ? loadCachedMealRules() : null;
    const pickup = cached && recognizeMealText(candidates, image.width * image.scale,
      image.height * image.scale, capturedAtMs, [], cached);
    const capture = !pickup?.meals.length && !pickup?.draft ? delivery ?? taxiCapture(rows, capturedAtMs) : undefined;
    if (capture === "missing_eta") return { ...none, taxi: "missing_eta" };
    if (capture) return handoff(capture, generation);
  }
  // The online express family has no sender role. The visible template decides which card owns its code.
  const parcel = recognizeParcelCodes(rows, capturedAtMs, onlineParcel);
  if (onlineParcel) return { parcel };
  if (onlineRequiresLocalOcr && !candidates.length) {
    onlineMealFields = undefined;
  }
  if ((!draftQR && !onlineMealFields && (parcel.lookup || parcel.independent || !candidates.length)) ||
      !scope || mealCredentialScope() !== scope) {
    return { parcel };
  }
  note.stage = "meal_recognition";
  const rules = draftRules ?? await ensureMealRules();
  if (!isCurrent()) return { ...none, cancelled: true };
  if (!rules) {
    note.skipReason = "no_meal_rules";
    return { parcel };
  }
  const meal = await traceRecognition(note, "meal_recognition",
    () => recognizeMealImage(image, candidates, capturedAtMs, rules, onlineMealFields, draftQR ?? barcodes, readMealRegion),
    value => value.meals.length + (value.draft ? 1 : 0));
  if (!isCurrent() || mealCredentialScope() !== scope) return { ...none, cancelled: true };
  if (draftQR) {
    if (currentLuckinDraft(scope, capturedAtMs)?.payload.createdAt !== draft?.payload.createdAt) {
      return { ...none, cancelled: true };
    }
    const completions = meal.meals.filter(value => value.payload.brandId === "ruixing" &&
      value.payload.code && value.payload.qrPayload);
    return completions.length === 1
      ? { ...none, meals: { ids: putMealObservations(scope, completions, true), scope } }
      : { ...none, retryLuckinCode: true };
  }
  if (meal.draft) {
    stageLuckinDraft(scope, meal.draft, automaticRescan, meal.pendingCode);
    return { parcel, draft: true };
  }
  if (!meal.meals.length) return { parcel };
  return { parcel, meals: { ids: putMealObservations(scope, meal.meals, true), scope } };
}

function notifyIndependentPickup(record: PickupCodeRecord, card: NonNullable<ReturnType<typeof independentPickupContent>>) {
  return notifyScreenPickupSaved({
    name: record.platform ? PLATFORM_ACCOUNT_NAMES[record.platform] : card.title,
    code: card.code, details: [record.note, card.location],
    iconPath: parcelCardArtwork(card).mark?.path,
    parameters: { [PARCEL_SHORTCUT_RECORD_PARAMETER]: record.id },
  });
}

async function recognizeShortcutParcel(parameter: NonNullable<typeof Intent.shortcutParameter>, automaticRescan: boolean,
  report: (outcome: string, records?: number) => void, note: ScreenNote = {}): Promise<string> {
  const capturedAtMs = Date.now();
  if (parameter.type === "json" && !Array.isArray(parameter.value) && parameter.value?.kind === SMS_SHORTCUT_KIND) {
    const stored = saveSmsPickupFromIntent(parameter.value, capturedAtMs);
    report(stored ? "pickup_saved" : "no_result", stored?.added ? 1 : 0);
    if (!stored) return "未识别到明确的取件信息。";
    const card = stored.added && independentPickupContent(stored.record);
    const message = card && stored.record ? await notifyIndependentPickup(stored.record, card) : "取件码已记录。";
    if (stored.record?.platform && mealCredentialScope()) await synchronizeParcelCloudRecords(4_000).catch(() => undefined);
    return message;
  }
  let rows: ParcelRow[] = [];
  let imageParcel: ReturnType<typeof recognizeParcelCodes> | undefined;
  if (parameter.type === "text") {
    rows = parcelTextRows(parameter.value);
  } else if (parameter.type === "fileURL") {
    const path = shortcutImagePath(parameter.value);
    const image = path ? UIImage.fromFile(path) : null;
    if (!image) {
      report("input_unavailable");
      return notifyScreenShortcutStatus("无法读取当前屏幕的截屏，请重新运行指令。");
    }
    const { parcel, meals, draft, retryLuckinCode, cancelled, recognized, takeout, taxi } =
      await recognizeShortcutImage(image, capturedAtMs, automaticRescan, note);
    if (cancelled) {
      report("cancelled");
      return "识别已取消，请重新运行。";
    }
    if (recognized) {
      if ("action" in recognized) {
        report("taxi_published");
        const { title, vehicle } = recognized.payload;
        return notifyScreenRecognition({
          title: "滴滴 · 已识别", iconPath: "capture/didi.png", details: [title, vehicle && "🚖 " + vehicle],
        });
      }
      report("takeout_accepted");
      const { provider, merchant, arrival } = recognized;
      return notifyScreenRecognition({
        title: provider === "meituan" ? "美团外卖 · 已识别" : "淘宝闪购 · 已识别",
        iconPath: provider === "meituan" ? "capture/meituan.png" : "capture/taobao_flash.png",
        details: [merchant && "🏪 " + merchant, arrival && "🛵 预计 " + arrival + " 送达"],
      });
    }
    if (takeout) {
      report(takeout === "failed" ? "failed" : "takeout_" + takeout);
      return notifyScreenShortcutStatus(takeout === "no_subscriber" ? "暂无接收设备，请在同账号的 Android 端派派助手中开启「外卖提醒」。" : "外卖提醒提交失败，请稍后重试。");
    }
    if (taxi) {
      report(taxi === "failed" ? "failed" : "taxi_" + taxi);
      return notifyScreenShortcutStatus({
        ended: "已提交结束行程请求。",
        no_match: "未找到匹配的打车行程。",
        missing_eta: "未识别到接驾或到达时间，请截取完整行程信息。",
        failed: "打车行程提交失败，请稍后重试。",
      }[taxi]);
    }
    if (retryLuckinCode) {
      report("no_result");
      return notifyScreenShortcutStatus(note.skipReason === "no_meal_rules"
        ? "瑞幸取餐码识别规则暂不可用，请稍后重试。"
        : "未识别到瑞幸取餐码，请打开取餐码页面重试。");
    }
    if (draft) {
      const manual = "已识别瑞幸订单，请打开取餐码再运行一次截屏识别。";
      if (!automaticRescan) {
        report("manual_rescan_required");
        return notifyScreenShortcutStatus(manual);
      }
      const scheduled = await scheduleScreenShortcutStatus("请在 3 秒内打开取餐码，等待自动二次识别");
      report(scheduled ? "automatic_rescan_requested" : "manual_rescan_required");
      return scheduled ? LUCKIN_RESCAN : manual;
    }
    if (meals?.ids.length) {
      report("meal_saved", meals.ids.length);
      await notifyShortcutMeals(meals.ids, meals.scope);
      await synchronizeMeals(5_000);
      return `已添加 ${meals.ids.length} 张取餐码，可在「待取」查看。`;
    }
    imageParcel = parcel;
  } else {
    report("invalid_input");
    return "请传入当前屏幕的截屏或短信正文。";
  }

  const { lookup, independent } = imageParcel ?? recognizeParcelCodes(rows, capturedAtMs);
  if (!lookup && !independent) {
    report("no_result");
    const message = "未识别到明确的运单号、取件码或寄件码。";
    return parameter.type === "fileURL" ? notifyScreenShortcutStatus("未识别到明确的取餐码、运单号、取件码或寄件码。") : message;
  }
  if (lookup && parameter.type === "text" && !lookup.pickup) stageShortcutLookup(lookup);
  const record = independent ? insertRecognizedParcelCode({ ...independent, id: UUID.string() }, capturedAtMs).record : undefined;
  report(record ? record.kind === "handoff" ? "handoff_saved" : "pickup_saved"
    : lookup?.pickup ? "pickup_recognized" : lookup && parameter.type === "text" ? "lookup_staged" : "waybill_recognized", record ? 1 : 0);
  if (parameter.type === "fileURL" || lookup?.pickup) {
    if (lookup) {
      const msg = await submitScreenShortcut(lookup, showShortcutPickupActivities);
      if (typeof synchronizeParcelCloudRecords === "function" && mealCredentialScope()) {
        await synchronizeParcelCloudRecords(4_000).catch(() => undefined);
      }
      return msg;
    }
    if (record?.kind === "pickup" || record?.kind === "handoff") {
      const card = independentPickupContent(record);
      if (card?.target) {
        const message = await notifyIndependentPickup(record, card);
        await showShortcutPickupActivities([card.target]);
        if (typeof synchronizeParcelCloudRecords === "function" && mealCredentialScope()) {
          await synchronizeParcelCloudRecords(4_000).catch(() => undefined);
        }
        return message;
      }
    }
  }
  if (record && typeof synchronizeParcelCloudRecords === "function" && mealCredentialScope()) {
    await synchronizeParcelCloudRecords(4_000).catch(() => undefined);
  }
  return "已识别快递信息，打开派派助手查看。";
}

async function run() {
  // D103: this host names itself on its lines and reports what an earlier runtime left unfinished (D4).
  writeRuntimeCapabilities("shortcut");
  const imagePaths = Intent.imagePathsParameter;
  const paths = imagePaths?.length ? imagePaths : Intent.fileURLsParameter;
  const input = Intent.shortcutParameter;
  const texts = [...(Intent.textsParameter ?? []), ...(input?.type === "text" ? [input.value] : [])];
  const screenVersion = shortcutVersion(texts, LUCKIN_RESCAN);
  const automaticRescan = screenVersion !== undefined || texts.includes(LUCKIN_RESCAN);
  const screenshot = paths?.length === 1
    ? { type: "fileURL" as const, value: paths[0] }
    : undefined;
  const parameter = automaticRescan && input?.type !== "fileURL" && screenshot ? screenshot : input ?? screenshot;
  if (parameter) {
    const screen = parameter.type === "fileURL";
    const finish = beginDiagnosticOperation("shortcut.screen", {
      stage: screen ? "screenshot" : "text", trigger: automaticRescan ? "luckin_rescan" : "shortcut",
    });
    const sms = parameter.type === "json" && !Array.isArray(parameter.value) && parameter.value?.kind === SMS_SHORTCUT_KIND;
    const revision = sms ? shortcutVersion(Intent.textsParameter ?? [], SMS_SHORTCUT_KIND) : screenVersion;
    if ((screen || sms) && revision !== undefined && revision < (sms ? SMS_SHORTCUT_VERSION : SCREEN_SHORTCUT_VERSION)) {
      finish("outdated_shortcut");
      flushDiagnostics();
      Script.exit(Intent.text(sms ? SMS_SHORTCUT_INSTALL_URL : SCREEN_SHORTCUT_INSTALL_URL));
      return;
    }
    let outcome = "failed";
    let records = 0;
    let failure: unknown;
    const note: ScreenNote = { flowId: finish.flowId };
    let message: string;
    try {
      message = await recognizeShortcutParcel(parameter, automaticRescan, (result, count = 0) => {
        outcome = result;
        records = count;
      }, note);
    } catch (error) {
      outcome = "failed";
      failure = error;
      message = screen ? "处理截屏识别结果失败，请稍后重试。" : "处理快递识别结果失败，请稍后重试。";
      if (screen) message = await notifyScreenShortcutStatus(message);
    } finally {
      // D119: the recognition stage reached, why it stopped early, and a failure's category.
      finish(outcome, {
        records,
        ...(note.stage ? { stage: note.stage } : {}),
        ...(outcome === "cancelled" && note.cancelReason ? { cancelReason: note.cancelReason } : {}),
        ...(note.skipReason ? { skipReason: note.skipReason } : {}),
        ...(failure !== undefined ? diagnosticErrorDetails(failure) : {}),
      }, outcome === "failed" ? "warning" : "info");
      flushDiagnostics();
    }
    Script.exit(Intent.text(message));
    return;
  }
  if (paths?.length || Intent.textsParameter?.length || Intent.urlsParameter?.length) {
    Script.exit(Intent.text("请运行截屏识别指令或短信自动化。"));
    return;
  }

  const startedAt = Date.now();
  try {
    backgroundHostBootstrap();
    const summary = await refreshAllShipments(undefined, backgroundRefreshOptions());
    // The international Watch rows follow the domestic pass, as on the widget (G-HIGH-10).
    let latest = !summary.skipReason ? summary.state : undefined;
    if (latest) {
      const watch = await refreshDueWatchShipments(latest);
      if (watch) latest = watch;
    }
    await Promise.all([
      // Pull cloud parcel updates, then supplement cloud-imported parcels still lacking tracks (120s Shortcut host allows paid recognition).
      typeof synchronizeParcelCloudRecords === "function" && typeof mealCredentialScope === "function" && mealCredentialScope()
        ? (async () => {
            await synchronizeParcelCloudRecords(5_000).catch(() => undefined);
            if (typeof enrichPendingCloudShipments === "function") {
              const enriched = await enrichPendingCloudShipments(undefined, {
                budgetMs: 8_000,
                backgroundHostSafe: true,
              }).catch(() => undefined);
              if (enriched && (!latest || enriched.revision > latest.revision)) latest = enriched;
            }
          })()
        : Promise.resolve(),
      typeof synchronizeMeals === "function"
        ? (async () => {
            if (typeof ensureMealRules === "function") {
              const ready = await ensureMealRules("meal_sync").catch(() => null);
              if (!ready) return;
            }
            await synchronizeMeals(5_000).catch(() => undefined);
          })()
        : Promise.resolve(),
    ]);
    if (typeof retireCompletedParcelActivities === "function" && latest) {
      await retireCompletedParcelActivities(latest);
    }
    // D103: the host's own line for its refresh, beside the refresh flow's lines.
    writeDiagnostic("intent.run.completed", { runtimeHost: "shortcut", stage: "refresh",
      result: summary.skipReason ? "skipped" : "completed", durationMs: Date.now() - startedAt });
    flushDiagnostics();
    Script.exit(Intent.text(refreshIntentMessage(summary)));
  } catch (error) {
    writeDiagnostic("intent.run.completed", { runtimeHost: "shortcut", stage: "refresh", result: "failed",
      durationMs: Date.now() - startedAt, ...diagnosticErrorDetails(error) }, "warning");
    flushDiagnostics();
    Script.exit(Intent.text("快递更新失败，请稍后重试。"));
  }
}

void run();

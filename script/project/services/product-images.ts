import { allowedProductImageURL } from "./product-image-url";
import { AbortController, fetch, Path, type AbortSignal } from "scripting";
import { utf8Data } from "./scripting-data";
import { writeDiagnostic, type DiagnosticDetails } from "./logger";
import { cachedProductImage, invalidateProductImageDirectoryCache, productImageCacheFiles, productImageCachePath, rememberProductImage,
  PRODUCT_IMAGE_TIMEOUT_MS as TIMEOUT_MS } from "./product-image-cache";

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 16 * 1024 * 1024;
const MAX_REDIRECTS = 4;
const THUMBNAIL_EDGE = 432;

// Same 40 px reference tile and two-glyph comparison as Android ProductImageClient.
const placeholderRows = [0x3fe3ff, 0x020241, 0x0202f9, 0x020351, 0x7ff221, 0x050251,
  0x0503ad, 0x090211, 0x091261, 0x111211, 0x61f3ff];
const checkedCainiaoImages = new WeakMap<UIImage, boolean>();

export function isCainiaoPlaceholder(image: UIImage): boolean {
  const known = checkedCainiaoImages.get(image);
  if (known !== undefined) return known;
  try {
    const sample = image.preparingThumbnail({ width: 40, height: 40 })?.getPixelData();
    const pixels = sample?.data.toUint8Array();
    if (!sample || !pixels || !sample.width || !sample.height || pixels.length !== sample.width * sample.height * 4) return false;
    const { width, height } = sample;
    const ink = (x: number, y: number) => (placeholderRows[y - 15] >> (31 - x)) & 1;
    function similarity(left: number, right: number, bytes: Uint8Array) {
      let dot = 0, energy = 0, reference = 0;
      for (let y = 4; y < 36; y++) {
        for (let x = left; x < right; x++) {
          const index = 4 * (Math.floor((y + 0.5) * height / 40) * width + Math.floor((x + 0.5) * width / 40));
          const expected = 6 * ink(x, y) + ink(x - 1, y) + ink(x + 1, y) + ink(x, y - 1) + ink(x, y + 1);
          for (let channel = 0; channel < 3; channel++) {
            const value = Math.floor((255 - bytes[index + channel]) * bytes[index + 3] / 255);
            dot += expected * value;
            energy += value * value;
          }
          reference += 3 * expected * expected;
        }
      }
      return energy ? dot / Math.sqrt(reference * energy) : 0;
    }
    const match = similarity(4, 36, pixels) >= 0.90 && similarity(4, 21, pixels) >= 0.87 && similarity(21, 36, pixels) >= 0.87;
    checkedCainiaoImages.set(image, match);
    return match;
  } catch { return false; }
}

async function decode(data: Data, signal: AbortSignal, details: DiagnosticDetails): Promise<UIImage | null> {
  if (signal.aborted || data.size <= 0 || data.size > MAX_IMAGE_BYTES) return null;
  const decodeStartedAt = Date.now();
  details.stage = "metadata";
  if (typeof ImageIO === "undefined" || typeof ImageIO.readMetadata !== "function") {
    details.result = "unavailable_api";
    return null;
  }
  // Inspect the encoded container before creating a bitmap, including cached files.
  const metadata = await ImageIO.readMetadata(data);
  const width = metadata.pixelWidth || 0, height = metadata.pixelHeight || 0;
  if (signal.aborted || !Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
      width <= 0 || height <= 0 || width * height > MAX_IMAGE_PIXELS) {
    details.result = "invalid_dimensions";
    return null;
  }
  details.stage = "decode";
  const image = UIImage.fromData(data)?.preparingThumbnail({
    width: THUMBNAIL_EDGE,
    height: THUMBNAIL_EDGE,
  }) || null;
  const decodeElapsedMs = Math.max(0, Date.now() - decodeStartedAt);
  details.loadDurationMs = decodeElapsedMs;
  details.decodeMs = (details.decodeMs || 0) + decodeElapsedMs;
  if (!image) details.result = "decode_failed";
  return image;
}

function cachePath(url: string): string {
  const hash = Crypto.sha256(utf8Data(url)).toHexString().toLowerCase();
  // Scripting exposes no cache directory; its temporary directory is system-purgeable.
  return Path.join(FileManager.temporaryDirectory, "pipi-product-images", `${hash}.img`);
}

async function cached(path: string, signal: AbortSignal, details: DiagnosticDetails): Promise<{ image: UIImage; data: Data } | null> {
  const readStartedAt = Date.now();
  try {
    const stat = await FileManager.stat(path);
    if (signal.aborted || stat.type !== "file" || stat.size <= 0 ||
        stat.size > MAX_IMAGE_BYTES || await FileManager.isLink(path)) {
      details.cacheLookupMs = (details.cacheLookupMs || 0) + Math.max(0, Date.now() - readStartedAt);
      return null;
    }
    const data = await FileManager.readAsData(path);
    const lookupElapsedMs = Math.max(0, Date.now() - readStartedAt);
    details.readDurationMs = lookupElapsedMs;
    details.cacheLookupMs = (details.cacheLookupMs || 0) + lookupElapsedMs;
    let image: UIImage | null = null;
    try { image = await decode(data, signal, details); }
    catch { /* A corrupt encoded cache is replaced by the next successful download. */ }
    if (!image && !signal.aborted) await FileManager.remove(path);
    return image ? { image, data } : null;
  } catch {
    details.cacheLookupMs = (details.cacheLookupMs || 0) + Math.max(0, Date.now() - readStartedAt);
    return null;
  }
}

export function initialProductImage(key: string, isRetained?: () => boolean): UIImage | null {
  try { if (isRetained && !isRetained()) return null; } catch { return null; }
  const remembered = cachedProductImage(key);
  if (remembered) return remembered;
  let paths: string[];
  try { paths = productImageCacheFiles(key); }
  catch { return null; }
  for (const path of paths) {
    try {
      const stat = FileManager.statSync(path);
      if (stat.type !== "file" || stat.size <= 0 || stat.size > MAX_IMAGE_BYTES || FileManager.isLinkSync(path)) continue;
      const data = FileManager.readAsDataSync(path);
      if (data.size <= 0 || data.size > MAX_IMAGE_BYTES) continue;
      // Only immutable record files published after ImageIO validation enter this synchronous first-frame path.
      const source = UIImage.fromData(data, 1);
      if (!source) continue;
      const width = source.width, height = source.height;
      if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
          width <= 0 || height <= 0 || width * height > MAX_IMAGE_PIXELS) continue;
      const image = source.preparingThumbnail({ width: THUMBNAIL_EDGE, height: THUMBNAIL_EDGE });
      const isCurrent = () => (!isRetained || isRetained()) && FileManager.existsSync(path) &&
        !FileManager.existsSync(path.replace(/\.img$/, ".deleted"));
      if (image && isCurrent()) return rememberProductImage(key, image, isCurrent);
    } catch { /* Missing or damaged cache files keep the normal asynchronous recovery path. */ }
  }
  return null;
}

type ImageOwner = { key: string; isRetained: () => boolean };

function retained(owner?: ImageOwner): boolean {
  try { return !owner || owner.isRetained(); } catch { return false; }
}

async function cache(path: string, data: Data, signal: AbortSignal, owner?: ImageOwner): Promise<void> {
  const pending = `${path}.pending-${Date.now()}-${Math.random().toString(36).slice(2) || "0"}`;
  try {
    if (signal.aborted || !retained(owner)) return;
    await FileManager.createDirectory(path.slice(0, path.lastIndexOf("/")), true);
    if (signal.aborted) return;
    await FileManager.writeAsData(pending, data);
    if (signal.aborted || !retained(owner)) return;
    // Keep the first published file when two detail views finish together.
    if (owner) {
      if (productImageCacheFiles(owner.key).length) return;
      FileManager.renameSync(pending, path);
      if (typeof invalidateProductImageDirectoryCache === "function") invalidateProductImageDirectoryCache();
      if (!retained(owner) || productImageCacheFiles(owner.key)[0] !== path) {
        FileManager.removeSync(path);
        if (typeof invalidateProductImageDirectoryCache === "function") invalidateProductImageDirectoryCache();
      }
    } else {
      await FileManager.rename(pending, path);
      if (typeof invalidateProductImageDirectoryCache === "function") invalidateProductImageDirectoryCache();
    }
  } catch {
    // An optional cache failure must not hide an already validated product image.
  } finally {
    try { await FileManager.remove(pending); } catch { /* Already published or absent. */ }
  }
}

function persistRecordImage(path: string, data: Data, owner: ImageOwner): void {
  // A decoded image belongs to the retained record even if its detail page closes.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  void cache(path, data, controller.signal, owner).finally(() => clearTimeout(timer));
}

async function download(url: string, controller: AbortController, details: DiagnosticDetails): Promise<Data | null> {
  const networkStartedAt = Date.now();
  details.stage = "request";
  details.result = "failed";
  const visited = new Set([url]);
  let redirects = 0, rejectedRedirect = false;
  try {
    const response = await fetch(url, {
      timeout: TIMEOUT_MS / 1000,
      signal: controller.signal,
      headers: {
        Accept: "image/jpeg,image/png,image/webp,image/gif",
        "Accept-Encoding": "identity",
      },
      handleRedirect: async (request) => {
        const target = allowedProductImageURL(request.url.trim());
        if (controller.signal.aborted || !target || visited.has(target) || ++redirects > MAX_REDIRECTS) {
          rejectedRedirect = true;
          details.result = "redirect_rejected";
          return null;
        }
        visited.add(target);
        return { ...request, url: target, method: "GET", body: undefined, cookies: [], headers: {
          Accept: "image/jpeg,image/png,image/webp,image/gif",
          "Accept-Encoding": "identity",
        } };
      },
    });
    details.stage = "response";
    details.httpStatus = response.status;
    const mime = (response.headers.get("content-type") || "").split(";", 1)[0].trim().toLowerCase();
    const length = response.headers.get("content-length");
    const expected = response.expectedContentLength;
    const finalURL = allowedProductImageURL(response.url.trim());
    if (controller.signal.aborted || rejectedRedirect || !response.ok ||
        !finalURL || !visited.has(finalURL) ||
        !["image/jpeg", "image/png", "image/webp", "image/gif"].includes(mime) ||
        (length != null && (!/^\d+$/.test(length.trim()) || Number(length) > MAX_IMAGE_BYTES)) ||
        (expected != null && expected >= 0 && expected > MAX_IMAGE_BYTES)) {
      details.result = rejectedRedirect || !finalURL || !visited.has(finalURL) ? "redirect_rejected"
        : !response.ok ? "http_error"
          : !["image/jpeg", "image/png", "image/webp", "image/gif"].includes(mime) ? "unsupported_type" : "body_limit";
      controller.abort();
      return null;
    }
    const reader = response.dataStream.getReader();
    details.stage = "body";
    const data = Data.fromIntArray([]);
    try {
      while (!controller.signal.aborted) {
        const { done, value } = await reader.read();
        if (done) {
          if (!data.size) details.result = "empty_body";
          return data.size > 0 ? data : null;
        }
        if (!value || data.size + value.size > MAX_IMAGE_BYTES) {
          details.result = "body_limit";
          controller.abort();
          return null;
        }
        data.append(value);
      }
      return null;
    } finally {
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  } finally {
    details.networkMs = Math.max(0, Date.now() - networkStartedAt);
  }
}

type SharedImageTask = {
  promise: Promise<UIImage | null>;
  waiters: number;
  controller: AbortController;
};

const warmInFlight = new Map<string, SharedImageTask>();

function awaitSharedImageTask(
  map: Map<string, SharedImageTask>,
  key: string,
  signal: AbortSignal | undefined,
  start: (controller: AbortController) => Promise<UIImage | null>,
): Promise<UIImage | null> {
  let entry = map.get(key);
  if (!entry) {
    const controller = new AbortController();
    const created: SharedImageTask = {
      waiters: 0,
      controller,
      promise: Promise.resolve(null),
    };
    created.promise = start(controller).finally(() => {
      if (map.get(key) === created) map.delete(key);
    });
    map.set(key, created);
    entry = created;
  }
  entry.waiters += 1;
  if (!signal) {
    return entry.promise.finally(() => {
      entry!.waiters = Math.max(0, entry!.waiters - 1);
    });
  }
  return new Promise<UIImage | null>((resolve) => {
    let settled = false;
    const release = () => {
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      release();
      entry!.waiters = Math.max(0, entry!.waiters - 1);
      if (entry!.waiters === 0) entry!.controller.abort();
      resolve(null);
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort);
    void entry!.promise.then(
      (image) => {
        if (settled) return;
        settled = true;
        release();
        entry!.waiters = Math.max(0, entry!.waiters - 1);
        resolve(signal.aborted ? null : image);
      },
      () => {
        if (settled) return;
        settled = true;
        release();
        entry!.waiters = Math.max(0, entry!.waiters - 1);
        resolve(null);
      },
    );
  });
}

/** Asynchronously reads and decodes a persisted product image into the memory cache without network requests. */
export async function warmCachedProductImage(
  key: string,
  signal?: AbortSignal,
  isRetained?: () => boolean,
): Promise<UIImage | null> {
  if (!key || signal?.aborted) return null;
  try { if (isRetained && !isRetained()) return null; } catch { return null; }
  const remembered = cachedProductImage(key);
  if (remembered) return remembered;
  const image = await awaitSharedImageTask(warmInFlight, key, signal, async (controller) => {
    let paths: string[] = [];
    try { paths = productImageCacheFiles(key); } catch { paths = []; }
    const details: DiagnosticDetails = { stage: "cache", result: "failed" };
    for (const existingPath of paths) {
      if (controller.signal.aborted) return null;
      const existing = await cached(existingPath, controller.signal, details);
      if (existing) {
        const current = () => {
          try {
            return (!isRetained || isRetained()) && FileManager.existsSync(existingPath) &&
              !FileManager.existsSync(existingPath.replace(/\.img$/, ".deleted"));
          } catch { return false; }
        };
        return current() ? rememberProductImage(key, existing.image, current) : null;
      }
    }
    return null;
  });
  if (!image || signal?.aborted) return null;
  try { if (isRetained && !isRetained()) return null; } catch { return null; }
  return image;
}

export type SignCodeImage = Readonly<{ thumbnail: UIImage; fullSize: () => UIImage }>;

/** A verification image belongs to the open detail, never to the durable product cache. */
export async function loadSignCodeImage(value: string, signal: AbortSignal): Promise<SignCodeImage | null> {
  let original: Data | undefined;
  const thumbnail = await loadImage(value, signal, undefined, undefined, data => { original = data; });
  const data = original;
  if (!thumbnail || !data || signal.aborted) return null;
  return { thumbnail, fullSize() {
    try { return UIImage.fromData(data, 1) ?? thumbnail; }
    catch { return thumbnail; }
  } };
}

/** Product images are optional; cancellation and every validation failure return null. */
export function loadProductImage(
  value: string,
  signal?: AbortSignal,
  owner?: ImageOwner,
  diagnosticIdentity?: DiagnosticDetails,
): Promise<UIImage | null> {
  return loadImage(value, signal, owner, diagnosticIdentity);
}

async function loadImage(
  value: string,
  signal?: AbortSignal,
  owner?: ImageOwner,
  diagnosticIdentity?: DiagnosticDetails,
  keepOriginal?: (data: Data) => void,
): Promise<UIImage | null> {
  if (signal?.aborted || !retained(owner)) return null;
  const remembered = owner ? cachedProductImage(owner.key) : null;
  if (remembered) return remembered;
  if (owner?.key && warmInFlight.has(owner.key)) {
    const warmed = await awaitSharedImageTask(warmInFlight, owner.key, signal, async () => null);
    if (signal?.aborted || !retained(owner)) return null;
    if (warmed) return rememberProductImage(owner.key, warmed, owner.isRetained);
  }
  const url = allowedProductImageURL(value.trim());
  if (!url && !owner) {
    writeDiagnostic("product.image.completed", {
      ...(diagnosticIdentity || {}),
      stage: "validation",
      result: "invalid_url",
    }, "warning");
    return null;
  }
  const startedAt = Date.now();
  const details: DiagnosticDetails = { ...(diagnosticIdentity || {}), stage: "cache", result: "failed" };
  let timedOut = false;
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(() => { timedOut = true; abort(); }, TIMEOUT_MS);
  signal?.addEventListener("abort", abort);
  let finishAbort: () => void = () => {};
  const cancelled = new Promise<null>((resolve) => { finishAbort = () => resolve(null); });
  controller.signal.addEventListener("abort", finishAbort);
  try {
    const work = async (): Promise<UIImage | null> => {
      let path: string | null = null;
      try { path = owner ? productImageCachePath(owner.key) : url && !keepOriginal ? cachePath(url) : null; }
      catch { /* A missing cache does not disable downloading. */ }
      if (path) {
        let paths = [path];
        try { if (owner) paths = productImageCacheFiles(owner.key); }
        catch { paths = []; }
        for (const existingPath of paths) {
          const existing = await cached(existingPath, controller.signal, details);
          if (existing) {
            details.stage = "cache";
            return owner ? rememberProductImage(owner.key, existing.image,
              () => retained(owner) && FileManager.existsSync(existingPath) &&
                !FileManager.existsSync(existingPath.replace(/\.img$/, ".deleted"))) : existing.image;
          }
        }
      }
      if (!url) { details.stage = "validation"; details.result = "invalid_url"; return null; }
      if (controller.signal.aborted) return null;
      if (owner && path) {
        let previous: Awaited<ReturnType<typeof cached>> = null;
        try { previous = await cached(cachePath(url), controller.signal, details); }
        catch { /* The temporary cache is optional, including its address calculation. */ }
        if (previous) {
          if (controller.signal.aborted || !retained(owner)) return null;
          const first = rememberProductImage(owner.key, previous.image, owner.isRetained);
          if (first === previous.image) persistRecordImage(path, previous.data, owner);
          details.stage = "cache";
          return first;
        }
      }
      const data = await download(url, controller, details);
      if (!data || controller.signal.aborted) return null;
      const image = await decode(data, controller.signal, details);
      if (!image || controller.signal.aborted || !retained(owner)) return null;
      keepOriginal?.(data);
      if (owner) {
        const first = rememberProductImage(owner.key, image, owner.isRetained);
        if (first !== image) return first;
      }
      if (path) {
        if (owner) persistRecordImage(path, data, owner);
        else await cache(path, data, controller.signal);
      }
      return controller.signal.aborted ? null : image;
    };
    const loaded = await Promise.race([work().catch(() => null), cancelled]);
    const image = controller.signal.aborted || !retained(owner) ? null
      : loaded && owner ? rememberProductImage(owner.key, loaded, owner.isRetained) : loaded;
    if (!signal?.aborted) writeDiagnostic("product.image.completed", {
      ...details, result: timedOut ? "timeout" : image ? "loaded" : details.result,
      durationMs: Date.now() - startedAt,
    }, image ? "info" : "warning");
    return image;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    controller.signal.removeEventListener("abort", finishAbort);
  }
}

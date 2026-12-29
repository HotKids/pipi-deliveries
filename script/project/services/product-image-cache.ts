import { Path } from "scripting";
import type { Shipment, ShipmentIdentity } from "../models";
import { utf8Data } from "./scripting-data";
import { writeDiagnostic } from "./logger";
import { gatewayCredentialForLocalCache } from "./credentials";
import { currentPlatformSessionInTurn } from "./platform-accounts";
import { pddParcelProductImage } from "./platform-parcel-merge";
import { shipmentLifecycleKey } from "./shipment-lifecycle";
import { isJingDongSourceShipment } from "./shipment-policy";

const images = new Map<string, { image: UIImage; isRetained?: () => boolean }>();
const MEMORY_LIMIT = 32;
export const PRODUCT_IMAGE_TIMEOUT_MS = 20_000;
// R5-NEW-09 ①: a cloud image's key carries a digest of its URL after its owner key (`<owner>.<variant>`), so a replaced
// cloud image is a new file and memory entry; the owner key alone still names every file of that record for cleanup.
const KEY = "[a-f0-9]{64}(?:\\.[a-f0-9]{16})?";
const IMAGE_NAME = new RegExp(`^${KEY}\\.\\d+-[a-z0-9]+\\.img$`);
const DELETE_NAME = new RegExp(`^${KEY}\\.\\d+-[a-z0-9]+\\.deleted$`);
const PENDING_NAME = new RegExp(`^${KEY}\\.\\d+-[a-z0-9]+\\.img\\.pending-(\\d+)-[a-z0-9]+$`);
const CACHE_KEY = new RegExp(`^${KEY}$`);
const FILE_STAMP = /^\d+-[a-z0-9]+\.img$/;

/** The record owner of a cache key: the key itself, or the part before a cloud image's URL variant. */
function ownerKey(key: string): string {
  return key.slice(0, 64);
}

/** Whether `name` is a file of exactly this key (a variant key's files are not its owner's own files). */
function fileOfKey(name: string, key: string): boolean {
  return name.startsWith(`${key}.`) && FILE_STAMP.test(name.slice(key.length + 1));
}

function directory(): string {
  return Path.join(FileManager.appGroupDocumentsDirectory, "pipi-deliveries", "product-images");
}

let cachedDirEntries: { dir: string; reader: unknown; names: string[] } | undefined;

export function invalidateProductImageDirectoryCache(): void {
  cachedDirEntries = undefined;
}

function cacheNames(refresh = false): string[] {
  const dir = directory();
  const reader = FileManager.readDirectorySync;
  if (!refresh && cachedDirEntries?.dir === dir && cachedDirEntries.reader === reader) {
    return cachedDirEntries.names;
  }
  try {
    const names = FileManager.readDirectorySync(dir, false).map(path => path.slice(path.lastIndexOf("/") + 1));
    cachedDirEntries = { dir, reader, names };
    return names;
  } catch {
    cachedDirEntries = undefined;
    return [];
  }
}

// A key is a pure function of its serialized inputs: the most recent inputs reuse their key instead of hashing again.
const keysByInput = new Map<string, string>();
const KEY_MEMORY_LIMIT = 256;

function scopeLookupToken(scope: readonly unknown[]): string {
  if (!scope.length) return "";
  let token = "";
  for (const item of scope) {
    token += `\0${typeof item}:${String(item)}`;
  }
  return token;
}

export function productImageCacheKey(identity: ShipmentIdentity, scope: readonly unknown[] = []): string {
  // Keep the persistent address stable across account refresh and order projection; memory validates its original lifecycle.
  try {
    const lookupKey = `${identity.bindingSource}\0${identity.id}\0${identity.sourceId}\0${identity.phone || ""}\0${identity.orderId || ""}${scopeLookupToken(scope)}`;
    const remembered = keysByInput.get(lookupKey);
    if (remembered !== undefined) {
      keysByInput.delete(lookupKey);
      keysByInput.set(lookupKey, remembered);
      return remembered;
    }
    const input = JSON.stringify([
      identity.bindingSource, identity.id, identity.sourceId, identity.phone || "", identity.orderId || "", ...scope,
    ]);
    const key = Crypto.sha256(utf8Data(input)).toHexString().toLowerCase();
    keysByInput.set(lookupKey, key);
    if (keysByInput.size > KEY_MEMORY_LIMIT) keysByInput.delete(keysByInput.keys().next().value!);
    return key;
  } catch {
    return "";
  }
}

export function sourceProductImageCacheKey(shipment: Shipment): string {
  const { identity } = shipment;
  // Only enhanced JD orders can restore a source image without its URL. Cainiao enhancement supplies tracking only.
  return identity.productImageURL || (identity.enhancedMode && identity.accountOrder && isJingDongSourceShipment(shipment))
    ? productImageCacheKey(identity) : "";
}

export function cainiaoImageCacheKey(shipment: Shipment): string {
  const fields = shipment.platformFields;
  const image = fields?.cainiaoImage;
  if (!fields || !image?.url) return "";
  return productImageCacheKey(shipment.identity, ["cainiao", fields.waybill, fields.waybillGeneration, image.generation, image.url]);
}

export function currentCainiaoImageCacheKey(shipment: Shipment): string {
  const image = shipment.platformFields?.cainiaoImage;
  if (!image?.url) return "";
  try {
    return currentPlatformSessionInTurn("cainiao", image.generation, true) ? cainiaoImageCacheKey(shipment) : "";
  } catch {
    return "";
  }
}

/**
 * The cloud image of a record under one Access Key scope. With its URL the key names that image (R5-NEW-09 ①: a changed
 * `productImageUrl` misses the earlier image); without one it is the record's owner key, which cleanup uses for every
 * image the record held.
 */
export function cloudProductImageCacheKey(shipment: Shipment, scope: string, url = ""): string {
  const owner = scope ? productImageCacheKey(shipment.identity, ["cloud", shipmentLifecycleKey(shipment), scope]) : "";
  if (!owner || !url) return owner;
  const variantInput = `cloud-url\0${url}`;
  const remembered = keysByInput.get(variantInput);
  if (remembered !== undefined) {
    keysByInput.delete(variantInput);
    keysByInput.set(variantInput, remembered);
    return `${owner}.${remembered}`;
  }
  try {
    const variant = Crypto.sha256(utf8Data(url)).toHexString().toLowerCase().slice(0, 16);
    keysByInput.set(variantInput, variant);
    if (keysByInput.size > KEY_MEMORY_LIMIT) keysByInput.delete(keysByInput.keys().next().value!);
    return `${owner}.${variant}`;
  } catch {
    return "";
  }
}

export function pddImageCacheKey(shipment: Shipment): string {
  if (!shipment.platformFields?.pddImage) return "";
  const url = pddParcelProductImage(shipment);
  return url ? productImageCacheKey(shipment.identity, ["pdd", shipmentLifecycleKey(shipment),
    shipment.platformFields?.pddImage?.association, url]) : "";
}

function imageCacheKeys(subject: Shipment | ShipmentIdentity, scope: string): string[] {
  if (!("identity" in subject)) return [productImageCacheKey(subject)];
  const cainiao = cainiaoImageCacheKey(subject);
  const cloud = cloudProductImageCacheKey(subject, scope);
  const pdd = pddImageCacheKey(subject);
  return [productImageCacheKey(subject.identity), ...(cainiao ? [cainiao] : []),
    ...(pdd ? [pdd] : []), ...(cloud ? [cloud] : [])];
}

export function productImageCachePath(key: string): string {
  if (!CACHE_KEY.test(key)) throw new Error("Invalid product image cache identity");
  return Path.join(directory(), `${key}.${Date.now()}-${Math.random().toString(36).slice(2) || "0"}.img`);
}

export function productImageCacheFiles(key: string): string[] {
  if (!CACHE_KEY.test(key)) return [];
  const dir = directory();
  const select = (names: string[]) => names.filter(name => IMAGE_NAME.test(name) && fileOfKey(name, key) &&
    !FileManager.existsSync(Path.join(dir, name.replace(/\.img$/, ".deleted"))))
    .sort().map(name => Path.join(dir, name));
  const hit = select(cacheNames(false));
  return hit.length ? hit : select(cacheNames(true));
}

export function cachedProductImage(key: string): UIImage | null {
  if (!key) return null;
  const entry = images.get(key);
  if (!entry) return null;
  try {
    if (entry.isRetained && !entry.isRetained()) { images.delete(key); return null; }
  } catch { return null; }
  images.delete(key);
  images.set(key, entry);
  return entry.image;
}

export function rememberProductImage(key: string, image: UIImage, isRetained?: () => boolean): UIImage {
  if (!key) return image;
  const existing = cachedProductImage(key);
  if (existing) return existing;
  images.set(key, { image, isRetained });
  if (images.size > MEMORY_LIMIT) images.delete(images.keys().next().value!);
  return image;
}

export function pruneProductImages(previous: readonly (Shipment | ShipmentIdentity)[],
  retained: readonly (Shipment | ShipmentIdentity)[], now = Date.now()): boolean {
  let failed = false;
  invalidateProductImageDirectoryCache();
  const names = new Set(cacheNames(true));
  try {
    let scope = "";
    try { scope = gatewayCredentialForLocalCache()?.scope ?? ""; }
    catch { /* Losing authorization must not stop cleanup of existing local products. */ }
    const keep = new Set(retained.flatMap(subject => imageCacheKeys(subject, scope)));
    if (keep.has("")) throw new Error("Product image identity unavailable");
    // A cloud image's variant key is kept or removed with its record's owner key.
    for (const key of images.keys()) if (!keep.has(key) && !keep.has(ownerKey(key))) images.delete(key);
    for (const key of new Set(previous.flatMap(subject => imageCacheKeys(subject, scope)))) {
      if (!key || keep.has(key)) continue;
      for (const remembered of [...images.keys()]) if (ownerKey(remembered) === key) images.delete(remembered);
      for (const name of names) {
        if (!IMAGE_NAME.test(name) || !name.startsWith(`${key}.`)) continue;
        try {
          const marker = name.replace(/\.img$/, ".deleted");
          FileManager.writeAsStringSync(Path.join(directory(), marker), "");
          names.add(marker);
        }
        catch {
          failed = true;
          try { FileManager.removeSync(Path.join(directory(), name)); } catch { /* Leave the successful cleanup markers replayable. */ }
        }
      }
    }
  } catch { failed = true; }
  try {
    // Markers name immutable files, so retrying an old deletion cannot remove a re-imported record's image.
    for (const name of names) {
      if (!DELETE_NAME.test(name)) continue;
      try {
        const path = Path.join(directory(), name.replace(/\.deleted$/, ".img"));
        if (FileManager.existsSync(path)) FileManager.removeSync(path);
        FileManager.removeSync(Path.join(directory(), name));
      } catch { failed = true; }
    }
    // A terminated runtime cannot run finally; preserve pending files until their writer's deadline has passed.
    for (const name of names) {
      const started = PENDING_NAME.exec(name)?.[1];
      if (started == null || !Number.isSafeInteger(Number(started)) ||
          now - Number(started) <= PRODUCT_IMAGE_TIMEOUT_MS) continue;
      try { FileManager.removeSync(Path.join(directory(), name)); }
      catch { failed = true; }
    }
  } catch { failed = true; }
  if (failed) {
    try { writeDiagnostic("product.image.cache_cleanup_failed", { stage: "cache", result: "failed" }, "warning"); }
    catch { /* Image cleanup cannot fail a saved shipment transaction. */ }
  }
  invalidateProductImageDirectoryCache();
  return !failed;
}

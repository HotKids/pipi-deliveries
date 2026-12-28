import type { ParcelPlatformFields } from "../models";

export type ProductName = Readonly<{ productName?: string; productNameObservedAt?: number; productNameManual?: true }>;

export function titleObservation(text: unknown, clock: unknown, manual?: unknown): ProductName {
  if (typeof text !== "string" || !text) return {};
  const at = typeof clock === "number" && Number.isSafeInteger(clock) && clock > 0 ? clock : 0;
  return { productName: text, ...(at ? { productNameObservedAt: at } : {}),
    ...(at && manual === true ? { productNameManual: true } : {}) };
}

export function savedCloudTitle(fields?: ParcelPlatformFields): ProductName {
  return titleObservation(fields?.cloudProductName, fields?.cloudProductNameObservedAtMs, fields?.cloudProductNameManual);
}

export function preferredProductName(previous: ProductName, incoming: ProductName): ProductName {
  if (!incoming.productName) return previous;
  if (!previous.productName) return incoming;
  if (previous.productNameManual !== incoming.productNameManual) {
    return previous.productNameManual ? previous : incoming;
  }
  const prior = previous.productNameObservedAt || 0;
  const next = incoming.productNameObservedAt || 0;
  // Repeated scans keep the first observation. An explicit edit has its own clock.
  if (!incoming.productNameManual && previous.productName === incoming.productName && prior && next) {
    return prior < next ? previous : incoming;
  }
  return prior > next ? previous : incoming;
}

export function changedCloudTitle(fields: ParcelPlatformFields | undefined, incoming: ProductName) {
  return titleChange(fields, preferredProductName(savedCloudTitle(fields), incoming));
}

function titleChange(fields: ParcelPlatformFields | undefined, title: ProductName) {
  const previous = savedCloudTitle(fields);
  if (title.productName === previous.productName && title.productNameObservedAt === previous.productNameObservedAt &&
      title.productNameManual === previous.productNameManual) return;
  return { cloudProductName: title.productName, cloudProductNameObservedAtMs: title.productNameObservedAt,
    cloudProductNameManual: title.productNameManual };
}

// Callers must first establish that both field sets belong to the same shipment.
export function retainedProductNames(own?: ParcelPlatformFields, carried?: ParcelPlatformFields) {
  if (!carried) return;
  const cloud = titleChange(own, preferredProductName(savedCloudTitle(carried), savedCloudTitle(own)));
  const newer = (carried.manualTitleEditedAtMs ?? 0) > (own?.manualTitleEditedAtMs ?? 0);
  // A migrated pre-edit-clock copy must not be reattached during the save that removes it.
  const legacy = !own?.manualTitle && !own?.manualTitleEditedAtMs && carried.manualTitle &&
    carried.manualTitle !== own?.cloudProductName;
  if (!newer && !legacy) return cloud;
  return { ...cloud, manualTitle: carried.manualTitle, manualTitleEditedAtMs: carried.manualTitleEditedAtMs };
}

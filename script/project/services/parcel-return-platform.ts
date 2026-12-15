import type { ParcelHandoffRecord } from "../models";

type ReturnPlatform = NonNullable<ParcelHandoffRecord["cloudReturnPlatform"]>;

const titles = {
  taobao: "淘宝退货", tmall: "天猫退货", jd: "京东退货", pinduoduo: "拼多多退货",
} as const satisfies Record<ReturnPlatform, string>;

function knownSource(platform: unknown): boolean {
  return platform === "cainiao" || platform === "pinduoduo";
}

export function returnPlatform(source: unknown, value: unknown): ReturnPlatform | undefined {
  return knownSource(source) && typeof value === "string" && Object.hasOwn(titles, value)
    ? value as ReturnPlatform : undefined;
}

export function localReturnPlatform(record: ParcelHandoffRecord): ReturnPlatform | undefined {
  if (!knownSource(record.platform) || !record.providerTitle) return undefined;
  return (Object.keys(titles) as ReturnPlatform[]).find(platform => titles[platform] === record.providerTitle);
}

export function cloudReturnTitle(record: ParcelHandoffRecord): string {
  const platform = returnPlatform(record.platform, record.cloudReturnPlatform);
  return platform ? titles[platform] : "";
}

type Capture = { platform?: unknown; waybill?: unknown; code?: unknown; capturedAt?: unknown; capturedAtMs?: unknown };

export function sameHandoffCapture(first: Capture, second: Capture): boolean {
  return knownSource(first.platform) && first.platform === second.platform && first.code === second.code &&
    (first.capturedAtMs ?? first.capturedAt) === (second.capturedAtMs ?? second.capturedAt) &&
    (!first.waybill || !second.waybill || first.waybill === second.waybill);
}

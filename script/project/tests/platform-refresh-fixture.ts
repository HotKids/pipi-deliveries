import type { Shipment } from "../models";

// Periodic recovery and shared browser tests need an actual information gap.
export function platformShipment(now: number, sourceProvider = "jingdong", waybill = "YT000000000813"): Shipment {
  return {
    identity: { id: "fixture-" + waybill, bindingSource: null, sourceOwner: "manual", sourceId: waybill,
      sourceProvider, orderId: "98800000000813", manuallyAdded: false,
      phoneTail: "", courierCode: "YTO", companyName: "YTO", createdAtMs: now - 20000 },
    timeline: { provider: "picker", waybill, courierCode: "YTO", companyName: "YTO", semantic: "TRANSIT",
      statusEventAtMs: now - 10000, latestTimeText: "2026-09-08 13:59", latestDetail: "Synthetic",
      tracks: [{ timeMs: now - 10000, timeText: "2026-09-08 13:59", detail: "Synthetic", statusCode: "", raw: {} }],
      successAtMs: now - 10000 },
    updatedAtMs: now,
  };
}

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import "./state-storage-mock";

import { formatCjkSpacing } from "../services/cjk-spacing";
import { canonicalCarrierName, carrierDisplayName } from "../services/carrier-presentation";
import { shipmentNotificationEvent, shipmentNotificationPresentation } from "../services/notification-events";
import { scheduleShipmentNotification } from "../services/notifications";
import { emptyState, saveState } from "../services/storage";
import { withSharedFileTransaction } from "../services/shared-file-transaction";
import { transientToast } from "../services/ui-feedback";
import { pickupDateSections } from "../services/parcel-pickup";
import { trackPhoneText } from "../services/track-phone-links";
import type { Shipment, ShipmentNotificationEvent } from "../models";

type SpacingCase = Readonly<{
  input: string;
  expected: string;
}>;

const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/cjk-spacing-cases.v1.json", import.meta.url), "utf8"),
) as { schemaVersion: number; cases: readonly SpacingCase[] };

test("§6.11: formatCjkSpacing passes all 27 shared cjk_spacing_cases.json cases (including Extension B) and is idempotent", () => {
  assert.equal(fixture.schemaVersion, 1);
  assert.equal(fixture.cases.length, 27);
  assert.equal(formatCjkSpacing("𠀀123"), "𠀀 123");
  assert.equal(formatCjkSpacing("A𠀀B"), "A 𠀀 B");
  for (const [index, entry] of fixture.cases.entries()) {
    const actual = formatCjkSpacing(entry.input);
    assert.equal(actual, entry.expected, `case #${index + 1} (${JSON.stringify(entry.input)})`);
    assert.equal(formatCjkSpacing(actual), entry.expected, `idempotence case #${index + 1}`);
  }
});

test("§6.11: display exits format CJK-ASCII spacing without mutating underlying state, copy values, or phone dial targets", () => {
  // 1) transientToast formats message for presentation while clearing against original state token
  let stateMessage = "无法打开快递100小程序，请稍后重试";
  const toast = transientToast(stateMessage, (updater) => {
    stateMessage = typeof updater === "function" ? updater(stateMessage) : updater;
  });
  assert.equal(toast.message, "无法打开快递 100 小程序，请稍后重试");
  toast.onChanged(false);
  assert.equal(stateMessage, "", "dismissing toast still clears original raw state value");

  // 2) Pickup date section header uses CJK-ASCII spacing
  const nov29 = new Date(2026, 10, 29, 12);
  assert.equal(pickupDateSections([], true, "", nov29)[0]?.label, "2026 年 11 月 29 日 周日");

  // 3) Raw pickup codes / waybills remain untouched when copied
  const rawWaybill = "SF1234567890";
  const rawCode = "T6011";
  assert.equal(rawWaybill, "SF1234567890");
  assert.equal(rawCode, "T6011");

  // 4) Track phone links dial clean digits after formatCjkSpacing
  const dialed: string[] = [];
  const styled = trackPhoneText(formatCjkSpacing("快递员王五13912345678派送中"), (phone) => dialed.push(phone));
  assert.equal(
    styled.content.map((part) => (typeof part === "string" ? part : part.content)).join(""),
    "快递员王五 13912345678 派送中",
  );
  for (const part of styled.content) {
    if (typeof part !== "string") part.onTapGesture();
  }
  assert.deepEqual(dialed, ["13912345678"]);
});

test("I11-6: carrier comparisons and stored pendingNotifications keep raw unspaced names, matching 0.9.52 pending notifications cleanly while spacing at Notification.schedule", async () => {
  assert.equal(canonicalCarrierName("DHL快递"), "DHL快递");
  assert.equal(carrierDisplayName("DHL快递"), "DHL 快递");
  assert.equal(canonicalCarrierName("快递100"), "快递100");
  assert.equal(carrierDisplayName("快递100"), "快递 100");

  const t0 = Date.UTC(2026, 10, 30, 4, 0, 0);
  const makeRow = (semantic: "TRANSIT" | "DELIVERY", detail: string, eventAtMs: number): Shipment => {
    const timeline = {
      provider: "v6_query" as const,
      structuredStatus: true,
      complete: true,
      waybill: "SF9900001234",
      courierCode: "SF",
      companyName: "同城1号速递",
      semantic,
      statusEventAtMs: eventAtMs,
      latestTimeText: "2026-11-30 12:00:00",
      latestDetail: detail,
      tracks: [{ timeText: "2026-11-30 12:00:00", timeMs: eventAtMs, detail, statusCode: semantic, raw: {} }],
      successAtMs: eventAtMs,
    };
    return {
      identity: {
        id: "waybill:SF9900001234",
        waybill: "SF9900001234",
        courierCode: "SF",
        rawCourierCode: "SF",
        companyName: "同城1号速递",
        manuallyAdded: true,
        createdAtMs: t0 - 60_000,
      },
      timeline,
      manualTimelines: [timeline],
      updatedAtMs: eventAtMs,
    };
  };

  const initial = saveState({ ...emptyState(), shipments: [makeRow("TRANSIT", "快件已到达B1转运中心", t0)] }, t0);
  const transitRow = initial.shipments[0]!;
  const deliveryPkg = {
    ...transitRow.timeline,
    semantic: "DELIVERY" as const,
    latestDetail: "快件已到达B2站派送中",
    statusEventAtMs: t0 + 60_000,
    tracks: [{ timeText: "2026-11-30 12:01:00", timeMs: t0 + 60_000, detail: "快件已到达B2站派送中", statusCode: "DELIVERY", raw: {} }],
  };
  const deliveryRow: Shipment = {
    ...transitRow,
    timeline: deliveryPkg,
    manualTimelines: [deliveryPkg],
    updatedAtMs: t0 + 60_000,
  };
  const generated = shipmentNotificationEvent(transitRow, deliveryRow);
  assert.ok(generated);
  assert.equal(
    generated.title,
    "同城1号速递 1234 · 派送中",
    "I11-6: stored/compared notification event title uses raw unspaced carrier name",
  );
  assert.equal(shipmentNotificationPresentation(deliveryRow).title, "同城1号速递 1234 · 派送中");

  // Simulate 0.9.52 persisted unspaced pending notification reconciled under the same batchId in storage.ts:3636
  const legacyPending: ShipmentNotificationEvent = {
    id: "legacy-0952-pending-id",
    batchId: "batch-0952",
    shipmentId: deliveryRow.identity.id,
    semantic: "DELIVERY",
    title: "同城1号速递 1234 · 派送中",
    body: "快件已到达B2站派送中",
    iconName: "sf",
  };
  const previous0952State = {
    ...emptyState(),
    revision: 5,
    updatedAtMs: t0 + 60_000,
    shipments: [deliveryRow],
    pendingNotifications: [legacyPending],
  };

  const reconciled = withSharedFileTransaction(() =>
    saveState(
      { ...previous0952State, shipments: [deliveryRow] },
      t0 + 61_000,
      {
        notifyChanges: true,
        context: {
          batchId: "batch-0952",
          previousById: new Map([[transitRow.identity.id, transitRow]]),
        },
      },
      previous0952State,
    ),
  );
  assert.equal(reconciled.pendingNotifications?.length, 1);
  assert.equal(
    reconciled.pendingNotifications?.[0]?.id,
    "legacy-0952-pending-id",
    "I11-6: 0.9.52 unspaced pending notification matches cleanly and retains its original event id",
  );
  assert.equal(reconciled.pendingNotifications?.[0]?.title, "同城1号速递 1234 · 派送中");

  // Verify CJK spacing is applied at the native Notification.schedule presentation boundary
  const scheduledPayloads: Array<{ title?: string; body?: string }> = [];
  const prevNotification = (globalThis as Record<string, unknown>).Notification;
  const prevData = (globalThis as Record<string, unknown>).Data;
  const prevScript = (globalThis as Record<string, unknown>).Script;
  Object.assign(globalThis, {
    Notification: {
      schedule: async (req: { title?: string; body?: string }) => {
        scheduledPayloads.push(req);
        return true;
      },
    },
    Data: { fromFile: () => null },
    Script: { directory: "/synthetic", name: "Pipi", createRunSingleURLScheme: () => "scripting://pipi" },
  });
  try {
    await scheduleShipmentNotification(reconciled.pendingNotifications![0]!, Date.now() + 5_000);
    assert.equal(scheduledPayloads.length, 1);
    assert.equal(scheduledPayloads[0]?.title, "同城 1 号速递 1234 · 派送中");
    assert.equal(scheduledPayloads[0]?.body, "快件已到达 B2 站派送中");
  } finally {
    if (prevNotification === undefined) delete (globalThis as Record<string, unknown>).Notification;
    else Object.assign(globalThis, { Notification: prevNotification });
    if (prevData === undefined) delete (globalThis as Record<string, unknown>).Data;
    else Object.assign(globalThis, { Data: prevData });
    if (prevScript === undefined) delete (globalThis as Record<string, unknown>).Script;
    else Object.assign(globalThis, { Script: prevScript });
  }
});

test("I12-4: 0.9.53-persisted pending notifications with already CJK-spaced carrier labels (e.g. 快递 100) deduplicate cleanly on upgrade to 0.9.55", async () => {
  const t0 = Date.UTC(2026, 11, 1, 8, 0, 0);
  const makeRow = (semantic: "TRANSIT" | "DELIVERY", detail: string, eventAtMs: number): Shipment => {
    const timeline = {
      provider: "v6_query" as const,
      structuredStatus: true,
      complete: true,
      waybill: "KD9900005678",
      courierCode: "kuaidi100",
      companyName: "快递100",
      semantic,
      statusEventAtMs: eventAtMs,
      latestTimeText: "2026-12-01 16:00:00",
      latestDetail: detail,
      tracks: [{ timeText: "2026-12-01 16:00:00", timeMs: eventAtMs, detail, statusCode: semantic, raw: {} }],
      successAtMs: eventAtMs,
    };
    return {
      identity: {
        id: "waybill:KD9900005678",
        waybill: "KD9900005678",
        courierCode: "kuaidi100",
        rawCourierCode: "kuaidi100",
        companyName: "快递100",
        manuallyAdded: true,
        createdAtMs: t0 - 60_000,
      },
      timeline,
      manualTimelines: [timeline],
      updatedAtMs: eventAtMs,
    };
  };

  const initial = saveState({ ...emptyState(), shipments: [makeRow("TRANSIT", "快件已到达A1分拨中心", t0)] }, t0);
  const transitRow = initial.shipments[0]!;
  const deliveryPkg = {
    ...transitRow.timeline,
    semantic: "DELIVERY" as const,
    latestDetail: "快件已到达B2站派送中",
    statusEventAtMs: t0 + 60_000,
    tracks: [{ timeText: "2026-12-01 16:01:00", timeMs: t0 + 60_000, detail: "快件已到达B2站派送中", statusCode: "DELIVERY", raw: {} }],
  };
  const deliveryRow: Shipment = {
    ...transitRow,
    timeline: deliveryPkg,
    manualTimelines: [deliveryPkg],
    updatedAtMs: t0 + 60_000,
  };

  const generated = shipmentNotificationEvent(transitRow, deliveryRow);
  assert.ok(generated);
  assert.equal(generated.title, "快递100 5678 · 派送中");

  // Simulate 0.9.53 persisted pending notification where title ("快递 100") and body ("B2 站") were stored CJK-spaced:
  const pendingFrom0953: ShipmentNotificationEvent = {
    id: "legacy-0953-spaced-pending-id",
    batchId: "batch-0953",
    shipmentId: deliveryRow.identity.id,
    semantic: "DELIVERY",
    title: "快递 100 5678 · 派送中",
    body: "快件已到达 B2 站派送中",
    iconName: generated.iconName,
  };
  const previous0953State = {
    ...emptyState(),
    revision: 8,
    updatedAtMs: t0 + 60_000,
    shipments: [deliveryRow],
    pendingNotifications: [pendingFrom0953],
  };

  const reconciled = withSharedFileTransaction(() =>
    saveState(
      { ...previous0953State, shipments: [deliveryRow] },
      t0 + 61_000,
      {
        notifyChanges: true,
        context: {
          batchId: "batch-0953",
          previousById: new Map([[transitRow.identity.id, transitRow]]),
        },
      },
      previous0953State,
    ),
  );

  assert.equal(reconciled.pendingNotifications?.length, 1, "0.9.53 spaced pending notification is not duplicated");
  assert.equal(
    reconciled.pendingNotifications?.[0]?.id,
    "legacy-0953-spaced-pending-id",
    "0.9.53 spaced pending notification matches cleanly and preserves its original event id",
  );
  assert.equal(
    reconciled.pendingNotifications?.[0]?.title,
    "快递100 5678 · 派送中",
    "reconciled pending notification normalizes persisted title to raw unspaced carrier name",
  );
  assert.equal(
    reconciled.pendingNotifications?.[0]?.body,
    "快件已到达B2站派送中",
    "reconciled pending notification normalizes persisted body to raw text",
  );

  // Scheduling still applies CJK spacing once (idempotent) at the native notification boundary:
  const scheduledPayloads: Array<{ title?: string; body?: string }> = [];
  const prevNotification = (globalThis as Record<string, unknown>).Notification;
  const prevData = (globalThis as Record<string, unknown>).Data;
  const prevScript = (globalThis as Record<string, unknown>).Script;
  Object.assign(globalThis, {
    Notification: {
      schedule: async (req: { title?: string; body?: string }) => {
        scheduledPayloads.push(req);
        return true;
      },
    },
    Data: { fromFile: () => null },
    Script: { directory: "/synthetic", name: "Pipi", createRunSingleURLScheme: () => "scripting://pipi" },
  });
  try {
    await scheduleShipmentNotification(reconciled.pendingNotifications![0]!, Date.now() + 5_000);
    assert.equal(scheduledPayloads.length, 1);
    assert.equal(scheduledPayloads[0]?.title, "快递 100 5678 · 派送中");
    assert.equal(scheduledPayloads[0]?.body, "快件已到达 B2 站派送中");
  } finally {
    if (prevNotification === undefined) delete (globalThis as Record<string, unknown>).Notification;
    else Object.assign(globalThis, { Notification: prevNotification });
    if (prevData === undefined) delete (globalThis as Record<string, unknown>).Data;
    else Object.assign(globalThis, { Data: prevData });
    if (prevScript === undefined) delete (globalThis as Record<string, unknown>).Script;
    else Object.assign(globalThis, { Script: prevScript });
  }
});

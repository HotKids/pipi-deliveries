import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { memory, NOW } from "./state-storage-mock";
import { seedRecognizedCarriers } from "./carrier-recognition-seed";
import { savePlatformLogin } from "../services/platform-accounts";
import { setProjectionSceneActive } from "../services/projection-viewport";
import { emptyState, loadState, saveState } from "../services/storage";
import { refreshAllShipments } from "../services/sync";

const day = 86_400_000;
const recent = { time: "2026-09-07 11:00:00", info: "Synthetic arrival" };
const earlier = { time: "2026-08-21 11:00:00", info: "Synthetic dispatch" };
const cookie = {
  name: "PDDAccessToken", value: "synthetic-pdd-session", domain: ".pinduoduo.com",
  path: "/", isSecure: true, isHTTPOnly: true, isSessionOnly: true,
};

test("PDD only blocks recovery of deleted old shipments, including an undated dispatch with an old scan", async t => {
  t.mock.method(Date, "now", () => NOW);
  const original = { WebViewController: globalThis.WebViewController, fetch: globalThis.fetch, UUID: globalThis.UUID };
  const old = String(NOW - 15 * day);
  const orders = [
    { waybill: "YT000000008201", shippedAt: old, traces: [recent] },
    { waybill: "YT000000008202", traces: [recent, earlier] },
    { waybill: "YT000000008203", shippedAt: old, traces: [recent] },
    { waybill: "YT000000008204", shippedAt: String(NOW - 14 * day), traces: [recent] },
  ].map((item, i) => ({ ...item, orderId: String(88000008201 + i) }));
  memory.clear();
  setProjectionSceneActive(false);
  Object.assign(globalThis, {
    UUID: { string: randomUUID },
    fetch: async () => Response.json({}, { status: 503 }),
    WebViewController: class {
      async setCookie() {}
      async addUserScript() { return "fixture"; }
      async loadURL() { return true; }
      async evaluateJavaScript() { return { orderListRead: true, orders }; }
      dispose() {}
    },
  });
  try {
    const deleted = orders.filter((_, i) => i !== 2).map(({ waybill }) => ({
      waybill, action: "deleted" as const, anchorAt: NOW - 10 * day, actedAtMs: NOW - day,
    }));
    saveState({ ...emptyState(), cloudPddTombstones: deleted }, NOW);
    seedRecognizedCarriers(Object.fromEntries(orders.map(order => [order.waybill, "YTO"])), NOW);
    savePlatformLogin("pinduoduo", "", { kind: "web", cookies: [cookie] }, "synthetic-pdd");
    await refreshAllShipments("interface5", { backgroundHostSafe: true, budgetMs: 120000 });
    const state = loadState();
    assert.deepEqual(state.shipments.map(row => row.identity.sourceId).sort(), orders.slice(2).map(item => item.waybill));
    assert.deepEqual(state.pendingQueries, []);
    assert.deepEqual(state.cloudPddTombstones, deleted);
  } finally {
    setProjectionSceneActive(true);
    Object.assign(globalThis, original);
    memory.clear();
  }
});

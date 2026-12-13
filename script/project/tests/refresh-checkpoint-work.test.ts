import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { memory, NOW } from "./state-storage-mock";
import { AccountApi } from "../services/account-api";
import { parseAccountSyncResponse } from "../services/account-parser";
import { parcelToShipment } from "../services/account-sync";
import { applyAccountShipment } from "../services/shipment-policy";
import { commitRefreshState, commitRoutePointers, emptyState, loadState, readAppStateSnapshot, saveState } from "../services/storage";
import { readDiagnostics, setDiagnosticsEnabled } from "../services/logger";
import { backgroundRefreshOptions } from "../services/background-refresh";
import { refreshAllShipments } from "../services/sync";

const source = "interface5";
const binding = { source, phone: "13800000000", boundAtMs: NOW - 86_400_000 } as const;
const rows = Array.from({ length: 6 }, (_, i) => ({
  mailNo: "987654321098100" + i, provider: "JingDong", cpCode: "JDKD", phone: binding.phone,
  stateNum: 104, details: [{ time: "2026-09-08 13:45:00", desc: "Synthetic carrier event" }],
}));
function seed(count: number) {
  const parcels = parseAccountSyncResponse(source, { code: 0, data: { expressList: rows.slice(0, count) } });
  const shipments = parcels.map(p => applyAccountShipment(undefined, parcelToShipment(p, [binding.phone], NOW)!, NOW));
  saveState({ ...emptyState(), bindings: [binding], shipments, feedSlotRebuiltAtMs: NOW }, NOW);
  return readAppStateSnapshot(NOW).state;
}
beforeEach(() => {
  Date.now = () => NOW;
  memory.clear();
});

test("unchanged list and link checkpoints reuse verified state without serializing both lists", () => {
  const base = seed(6);
  const [row] = base.shipments;
  const incoming = { ...base, shipments: [...base.shipments].reverse().map(item => item !== row ? item : ({
    ...item, updatedAtMs: NOW + 1, timeline: { ...item.timeline, successAtMs: NOW + 1 },
  })) };
  const parse = JSON.parse, stringify = JSON.stringify;
  const payload = parse(String(memory.get("pipi_deliveries_state_v1"))).payload;
  let reads = 0, fullComparisons = 0;
  JSON.parse = (text, reviver) => {
    if (text === payload) reads++;
    return parse(text, reviver);
  };
  JSON.stringify = ((value: any, replacer: any, space: any) => {
    if (typeof replacer === "function" && value?.shipments && value.pendingQueries) fullComparisons++;
    return stringify(value, replacer, space);
  }) as typeof JSON.stringify;
  try {
    const commit = commitRefreshState(base, incoming, source, NOW);
    assert.equal(commit.acceptedShipmentIds?.size, 6);
    assert.equal(commit.state.revision, base.revision);
    const next = commitRoutePointers(commit.state, commit.state, [{ owner: "shipment", targetId: row.identity.id }], NOW);
    assert.equal(next.revision, base.revision);
  } finally {
    JSON.parse = parse;
    JSON.stringify = stringify;
  }
  assert.deepEqual({ reads, fullComparisons }, { reads: 0, fullComparisons: 0 });
});

test("a changed image is saved once and an obsolete refresh cannot reclaim a deleted row or route", () => {
  const base = seed(2);
  const [first, second] = base.shipments;
  const image = "https://example.invalid/product.jpg";
  const next = { ...base, shipments: [second, { ...first, identity: { ...first.identity, productImageURL: image } }] };
  const changed = commitRefreshState(base, next, source, NOW).state;
  assert.equal(changed.revision, base.revision + 1);
  assert.equal(loadState(NOW).shipments.find(row => row.identity.id === first.identity.id)?.identity.productImageURL, image);
  const removed = saveState({ ...changed, shipments: [second] }, NOW + 1);
  const late = commitRefreshState(base, next, source, NOW + 2);
  assert.equal(late.state.revision, removed.revision);
  assert.equal(late.acceptedShipmentIds?.has(first.identity.id), false);
  assert.throws(() => commitRoutePointers(base, next, [{ owner: "shipment", targetId: first.identity.id }], NOW + 2));
});

test("an interactive pull gives the published list a host turn before the rest of the refresh", async () => {
  const initial = seed(0);
  const sync = AccountApi.prototype.sync;
  Object.assign(Crypto, { generateSymmetricKey: () => ({ toHexString: () => "a".repeat(32) }) });
  AccountApi.prototype.sync = async () => ({ code: 0, data: { expressList: rows.slice(0, 1) } });
  const events: string[] = [];
  try {
    const summary = await refreshAllShipments(undefined, {
      forceManualRefresh: true, accountListOnly: true,
      onAccountCheckpoint({ state }) {
        if (state.revision > initial.revision && loadState(NOW).revision === state.revision) events.push("published");
        setTimeout(() => events.push("host turn"), 0);
      },
    });
    assert.equal(summary.succeeded, 1);
    assert.deepEqual(events, ["published", "host turn"]);
  } finally {
    AccountApi.prototype.sync = sync;
  }
});

test("only widget list requests borrow 500 ms and share the prepared state with the refresh", async () => {
  const sync = AccountApi.prototype.sync;
  const parse = JSON.parse;
  try {
    for (const widgetTimeline of [false, true]) {
      memory.clear();
      seed(1);
      setDiagnosticsEnabled(true);
      const payload = parse(String(memory.get("pipi_deliveries_state_v1"))).payload;
      let parses = 0, readsAtRequest = -1;
      JSON.parse = (text, reviver) => {
        if (text === payload) parses++;
        return parse(text, reviver);
      };
      AccountApi.prototype.sync = async () => {
        readsAtRequest = parses;
        return { code: 0, data: { expressList: [] } };
      };
      await refreshAllShipments(undefined, { ...backgroundRefreshOptions(7_000), widgetTimeline, accountListOnly: true });
      JSON.parse = parse;
      const completed = readDiagnostics().find(entry => entry.event === "account.sync.completed");
      assert.equal(completed?.details.budgetMs, widgetTimeline ? 4_500 : 4_000);
      if (widgetTimeline) assert.equal(readsAtRequest, 0);
    }
  } finally {
    JSON.parse = parse;
    AccountApi.prototype.sync = sync;
  }
});

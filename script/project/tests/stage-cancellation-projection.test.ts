import assert from "node:assert/strict";
import { createProjectionFixture } from "./order-projection-fixture";
import { readDiagnostics } from "../services/logger";
import { test } from "node:test";
import { NOW } from "./state-storage-mock";
import { loadState } from "../services/storage";
import { refreshAllShipments, runShipmentRefreshForTesting, synchronizeAccountListForTesting } from "../services/sync";
import type { AccountParcelDto } from "../services/account-parser";

// 用户 2026-09-28（「都修」第 1 条）：父刷新被取消时，已经记了开始的 account.sync 与 order.projection（列表京粉页
// webview、详情京粉页 detail_webview）照样记它们自己的 .failed，errorCategory=cancelled，然后取消照旧往外抛。

const PHONE = "13800009996";
const ORDER = "3999999000000006";
const OWNER_ID = `interface5:account:${ORDER}`;
const REFERENCE = "https://u.jd.com/forward?synthetic=cancelled-stage";
const WAYBILL = "JD9990000000006";

const fixture = createProjectionFixture(PHONE, ORDER, REFERENCE, WAYBILL);
const { seed, until, loadedUrls, events, releaseMount } = fixture;

function cancelledEnds(event: string, stage: string) {
  return events(event).filter((entry) => entry.details.stage === stage);
}

test("a list union page cut off when the flow loses its lease ends its projection stage as cancelled", async () => {
  seed();
  fixture.holdMount = true;
  const refresh = refreshAllShipments();
  await until(() => fixture.mountWaiting);
  fixture.clock += 57 * 60_000;
  releaseMount();
  await assert.rejects(refresh);
  // D4: the page attempt writes no start line; its cancelled end carries why the page opened.
  const ended = cancelledEnds("order.projection.failed", "webview");
  assert.equal(ended[0]?.details.projectionReason, "scheduled");
  assert.equal(ended.length, 1, JSON.stringify(readDiagnostics().map((e) => [e.event, e.details.stage])));
  assert.equal(ended[0]!.details.errorCategory, "cancelled");
});

test("an expired page budget alone stays a timeout while the refresh still owns its lease", async () => {
  seed();
  fixture.holdMount = true;
  const refresh = refreshAllShipments();
  await until(() => fixture.mountWaiting);
  fixture.clock += 21_000;
  releaseMount();
  await refresh;
  const ended = cancelledEnds("order.projection.failed", "webview");
  assert.equal(ended.length, 1);
  assert.equal(ended[0]!.details.errorCategory, "timeout");
  assert.equal(loadedUrls.length, 0);
});

test("an account list request cut off by the parent refresh ends its stage as cancelled", async () => {
  seed();
  const controller = new AbortController();
  globalThis.fetch = (async (url: string) => {
    const path = new URL(url).pathname;
    if (path !== "/api/express/accounts/sync") return { ok: false, status: 503, text: async () => "Synthetic offline" };
    controller.abort();
    throw new Error("Synthetic request cut off");
  }) as unknown as typeof fetch;
  await assert.rejects(synchronizeAccountListForTesting(loadState(), "interface5", NOW, new Map(), "cancelled-list",
    NOW + 30_000, undefined, controller.signal), (error: unknown) => error instanceof Error && error.name === "OperationTimeoutError");
  // D4: the list stage writes no start line; its cancelled end carries its budget.
  const ended = cancelledEnds("account.sync.failed", "v5_list");
  assert.equal(typeof ended[0]?.details.budgetMs, "number");
  assert.equal(ended.length, 1, JSON.stringify(readDiagnostics().map((e) => [e.event, e.details.stage])));
  assert.equal(ended[0]!.details.errorCategory, "cancelled");
});

test("a detail union page cut off by the parent refresh ends its projection stage as cancelled", async () => {
  seed();
  const controller = new AbortController();
  let pages = 0;
  await assert.rejects(runShipmentRefreshForTesting(OWNER_ID,
    { isCurrent: () => true, deadlineAtMs: fixture.clock + 30_000, signal: controller.signal },
    { trigger: "detail_pull", forceManualRefresh: true }, {
      refreshAccountParcel: async (): Promise<AccountParcelDto | null> => null,
      projectAccountOrderWithCarrier: async () => {
        pages++;
        controller.abort();
        throw new Error("Synthetic page cut off");
      },
      refreshWebTimeline: async () => null,
      queryManualForSource: async () => ({ result: "empty_response" as const, shipment: null, pending: null, routeUrl: "" }),
    }), (error: unknown) => error instanceof Error && error.name === "OperationTimeoutError");
  assert.equal(pages, 1);
  const ended = cancelledEnds("order.projection.failed", "detail_webview");
  assert.equal(ended[0]?.details.projectionReason, "forced", "the cancelled end carries why the page opened (D4)");
  assert.equal(ended.length, 1, JSON.stringify(readDiagnostics().map((e) => [e.event, e.details.stage])));
  assert.equal(ended[0]!.details.errorCategory, "cancelled");
});

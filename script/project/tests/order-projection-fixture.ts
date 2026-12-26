import { createHmac } from "node:crypto";
import { memory, NOW } from "./state-storage-mock";

import type { Shipment } from "../models";
import { parseAccountSyncResponse } from "../services/account-parser";
import { parcelToShipment } from "../services/account-sync";
import { saveGatewayToken } from "../services/credentials";
import { readDiagnostics, setDiagnosticsEnabled } from "../services/logger";
import {
  registerProjectionViewportHost,
  setProjectionSceneActive,
} from "../services/projection-viewport";
import { saveOrderProjectionReferences } from "../services/routes";
import { applyAccountShipment } from "../services/shipment-policy";
import { emptyState, loadState, saveState } from "../services/storage";

export function createProjectionFixture(PHONE: string, ORDER: string, REFERENCE: string, WAYBILL: string) {
  const OWNER_ID = `interface5:account:${ORDER}`;
  let clock = NOW;
  const realNow = Date.now;
  Date.now = () => clock;
  process.on("exit", () => { Date.now = realNow; });
  Object.assign(Crypto, {
    hmacSHA256: (value: string, key: string) => ({
      toHexString: () => createHmac("sha256", key).update(value).digest("hex"),
    }),
    generateSymmetricKey: () => ({ toHexString: () => "0123456789abcdef0123456789abcdef" }),
  });
  Object.assign(Data, { fromFile: () => null });

  const providerTime = (at: number) =>
    new Date(at + 8 * 3600000).toISOString().slice(0, 19).replace("T", " ");
  const loadedUrls: string[] = [];
  Object.assign(globalThis, {
    Notification: { schedule: async () => undefined },
    Widget: { reloadAll() {} },
    Script: { directory: "/synthetic", name: "Synthetic", createRunSingleURLScheme: () => "synthetic://shipment" },
    WebViewController: class {
      async loadURL(url: string) { loadedUrls.push(url); return true; }
      async evaluateJavaScript() {
        return { extractionSource: "probe", waybillCode: WAYBILL, companyName: "京东快递", traceList: [
          { time: providerTime(NOW - 3600000), desc: "快件已到达【深圳万丰站】" },
          { time: providerTime(NOW - 86400000), desc: "快件已揽收" },
        ] };
      }
      dispose() {}
    },
  });

  // The app root's slot. A held mount stands for the page waiting for its viewport.
  let holdMount = false;
  let mountWaiting = false;
  let releaseMount = () => {};
  registerProjectionViewportHost({
    mount: () => new Promise<boolean>((resolve) => {
      if (!holdMount) {
        resolve(true);
        return;
      }
      mountWaiting = true;
      releaseMount = () => {
        mountWaiting = false;
        resolve(true);
      };
    }),
    unmount: () => {},
  });

  // Raw 103: past pickup, so every refresh flow that may open the page opens it.
  const record = {
    mailNo: ORDER, provider: "JingDong", cpCode: "JDKD", name: "京东商品快递", phone: PHONE, stateNum: 103,
    details: [{ time: providerTime(NOW - 3600000), desc: "您的订单已出库" }],
    jumpList: [{ type: "h5", link: REFERENCE }],
  };
  const requests: string[] = [];
  const fetchOrders = (async (url: string) => {
    const path = new URL(url).pathname;
    requests.push(path);
    if (path !== "/api/express/accounts/sync") {
      return { ok: false, status: 503, text: async () => "Synthetic offline" };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ code: 0, data: { expressList: [record] } }) };
  }) as typeof fetch;

  function storedOrder(): Shipment {
    const parcel = parseAccountSyncResponse("interface5", { code: 0, data: { expressList: [record] } })[0]!;
    return applyAccountShipment(undefined, parcelToShipment(parcel, [PHONE], NOW - 3600000)!, NOW - 3600000);
  }

  function seed() {
    clock = NOW;
    globalThis.fetch = fetchOrders;
    mountWaiting = false;
    releaseMount = () => {};
    memory.clear();
    setDiagnosticsEnabled(true);
    saveState({
      ...emptyState(),
      shipments: [storedOrder()],
      bindings: [{ source: "interface5", phone: PHONE, boundAtMs: NOW - 86400000 }],
      feedSlotRebuiltAtMs: NOW - 86400000,
    }, NOW);
    saveOrderProjectionReferences([{ ownerId: OWNER_ID, source: "interface5", url: REFERENCE }], NOW);
    saveGatewayToken("AbCdEfGh_123-456");
    loadedUrls.length = 0;
    requests.length = 0;
    holdMount = false;
    setProjectionSceneActive(true);
  }

  async function until(condition: () => boolean, timeoutMs = 4_000): Promise<void> {
    const deadline = realNow() + timeoutMs;
    while (!condition()) {
      if (realNow() > deadline) throw new Error("condition not reached");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  const owner = () => loadState().shipments.find((shipment) => shipment.identity.id === OWNER_ID)!;
  const events = (event: string) => readDiagnostics().filter((entry) => entry.event === event);

  return {
    seed, until, loadedUrls, requests, owner, events,
    get clock() { return clock; },
    set clock(value: number) { clock = value; },
    set holdMount(value: boolean) { holdMount = value; },
    get mountWaiting() { return mountWaiting; },
    releaseMount: () => releaseMount(),
  };
}

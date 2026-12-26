import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { memory } from "./state-storage-mock";
import type { Shipment } from "../models";
import { savePlatformLogin, platformSession } from "../services/platform-accounts";
import {
  parseJdExpressOrderList,
  parseJdStaffInfo,
  refreshJdEnhancement,
  readCachedJdEnhancement,
  loadCachedJdSignPhoto,
  resetJdExpressCacheForTest,
  sanitizeJdSignCode,
  sanitizeJdSignImageURL,
} from "../services/jd-express-enhancement";

assert.deepEqual(parseJdStaffInfo({ data: { staffName: "张三", phone: "13800138000" } }), {
  name: "张三",
  phone: "13800138000",
});

const map = parseJdExpressOrderList({
  packageReceiveData: {
    orderInfos: [{
      baseOrderInfo: { customOrderNo: "JD000012345678" },
      shipmentInfo: {
        extendProps: { signVerifyCode: "4821" },
        endStation: { staffInfo: { staffName: "李四", staffTelephone: "13800000002" } },
      },
    }],
  },
});
assert.deepEqual(map.get("JD000012345678"), {
  signCode: "4821",
  staffName: "李四",
  staffPhone: "13800000002",
});

assert.equal(
  sanitizeJdSignImageURL("http://oss.jdcloud.local/sign/synthetic.jpg?Signature=abc"),
  "https://oss.jdcloud.com/sign/synthetic.jpg?Signature=abc",
);
assert.equal(sanitizeJdSignImageURL("https://evil.example/sign.jpg"), "");
assert.equal(sanitizeJdSignImageURL("https://user@oss.jdcloud.com/sign.jpg"), "");
assert.equal(sanitizeJdSignCode("null"), "");
assert.equal(sanitizeJdSignCode("4821"), "4821");
console.log("jd express enhancement: parsing and sign image allowlist passed");

const now = Date.now();
const bill = "JD000000001234";
const shipment: Shipment = {
  identity: { id: "synthetic-jd", bindingSource: null, sourceOwner: "manual", sourceId: bill, phoneTail: "",
    courierCode: "JD", companyName: "JD", manuallyAdded: true, createdAtMs: now - 1000 },
  timeline: { provider: "picker", waybill: bill, courierCode: "JD", companyName: "JD", semantic: "DELIVERY",
    statusEventAtMs: now, latestTimeText: "", latestDetail: "Synthetic delivery", tracks: [], successAtMs: now },
  updatedAtMs: now,
};
const credentials = { kind: "web" as const, cookies: [{ name: "pt_key", value: "synthetic-jd-session",
  domain: ".jd.com", path: "/", isSecure: true, isHTTPOnly: true, isSessionOnly: false }] };
const pages: number[] = [];
let photoRequests = 0;
let pendingPhoto = false;
let writes = 0;
let replaceAccount = false;
let sendNewCode = false;
const previousFetch = globalThis.fetch;
memory.clear();
Object.assign(globalThis, { UUID: { string: randomUUID } });
savePlatformLogin("jingdong", "", credentials, "synthetic-jd");
const bitmap = { width: 30, height: 20, preparingThumbnail: () => bitmap };
Object.assign(globalThis, { UIImage: { fromData: () => bitmap } });
Object.assign(FileManager, {
  temporaryDirectory: "/synthetic",
  createDirectory: async () => undefined,
  writeAsData: async (path: string, value: unknown) => { writes++; memory.set("file:" + path, value); },
  readAsDataSync: (path: string) => memory.get("file:" + path),
});
Object.assign(globalThis, {
  fetch: async (url: string, options: { body?: string }) => {
    if (url.endsWith("/searchOrderNew")) {
      const { pageInfo } = JSON.parse(options.body!)[0];
      assert.equal(pageInfo.pageSize, 20);
      const page = pageInfo.pageNum;
      pages.push(page);
      if (replaceAccount) savePlatformLogin("jingdong", platformSession("jingdong")!.generation, credentials, "new-account");
      const rows = Array.from({ length: 20 }, (_, index) => ({
        baseOrderInfo: { customOrderNo: page === 3 && index === 19 || sendNewCode ? bill : "JDTEST00000" + page + index },
        shipmentInfo: { extendProps: { signVerifyCode: sendNewCode ? "8123" : "4821" },
          endStation: { staffInfo: { staffName: "Synthetic", staffTelephone: "13800000002" } } },
      }));
      return Response.json({ packageReceiveData: { orderInfos: rows } });
    }
    if (url.endsWith("/queryStaffInfoFromTrace")) return Response.json({ data: {} });
    if (url.endsWith("/getSignImageOssUrlWithPin")) {
      photoRequests++;
      if (pendingPhoto) return Response.json({ data: "" });
      return Response.json({ data: "https://oss.jdcloud.com/sign/synthetic.jpg" });
    }
    assert.equal(url, "https://oss.jdcloud.com/sign/synthetic.jpg");
    return { ok: true, headers: new Headers({ "Content-Type": "image/jpeg" }), data: async () => ({ size: 6 }) };
  },
});
try {
  const delivery = await refreshJdEnhancement(shipment, undefined, true);
  assert.deepEqual(pages, [1, 2, 3]);
  assert.equal(delivery?.signCode, "4821");
  assert.equal(photoRequests, 0, "a forced delivery refresh must not request a sign photo");
  assert.equal(readCachedJdEnhancement({ ...shipment, forcedCompletedAtMs: now })?.signCode, "");
  const reused = { ...shipment, waybillReuseAtMs: now };
  assert.equal(readCachedJdEnhancement(reused), null, "same account, same row ID and bill, new lifecycle");
  sendNewCode = true;
  assert.equal((await refreshJdEnhancement(reused))?.signCode, "8123", "the list cache cannot cross lifecycles");
  const done: Shipment = { ...reused, timeline: { ...shipment.timeline, semantic: "COMPLETED" } };
  assert.equal(readCachedJdEnhancement(done)?.signCode, "");
  assert.equal((await refreshJdEnhancement(done))?.hasSignPhoto, true);
  assert.equal(loadCachedJdSignPhoto(done, true), bitmap);
  assert.equal(loadCachedJdSignPhoto({ ...done, waybillReuseAtMs: now + 1 }), null);
  assert.equal(loadCachedJdSignPhoto(reused), null);
  resetJdExpressCacheForTest();
  assert.equal(loadCachedJdSignPhoto(done), bitmap);
  await refreshJdEnhancement(done, undefined, true);
  assert.equal(photoRequests, 1, "a locally saved photo survives another refresh");
  assert.equal(writes, 1);

  pendingPhoto = true;
  const awaitingPhoto = { ...done, waybillReuseAtMs: now + 1 };
  await refreshJdEnhancement({ ...reused, waybillReuseAtMs: now + 1 });
  assert.equal((await refreshJdEnhancement(awaitingPhoto))?.hasSignPhoto, false);
  assert.equal(photoRequests, 2, "completion can check for a missing photo during the in-transit cooldown");
  await refreshJdEnhancement(awaitingPhoto);
  assert.equal(photoRequests, 2, "reopening must not repeatedly request a photo that is not ready yet");
  pendingPhoto = false;
  assert.equal((await refreshJdEnhancement(awaitingPhoto, undefined, true))?.hasSignPhoto, true);
  assert.equal(photoRequests, 3, "the user can still retry a pending photo");

  replaceAccount = true;
  const later = { ...shipment, waybillReuseAtMs: now + 2 };
  assert.equal(await refreshJdEnhancement(later), null, "discard a response after account replacement");
  assert.equal(readCachedJdEnhancement(done), null);
  assert.equal(await refreshJdEnhancement(later, undefined, false, () => false), null);
} finally {
  globalThis.fetch = previousFetch;
  memory.clear();
  resetJdExpressCacheForTest();
}

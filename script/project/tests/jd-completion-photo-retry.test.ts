import assert from "node:assert/strict";
import test from "node:test";
import { memory } from "./state-storage-mock";
import type { Shipment } from "../models";
import { platformSession, saveJdNickname, savePlatformLogin } from "../services/platform-accounts";
import { loadCachedJdSignPhoto, readCachedJdEnhancement, refreshJdEnhancement, resetJdExpressCacheForTest } from "../services/jd-express-enhancement";

const bill = "JD000000008765";
const photo = "https://oss.jdcloud.com/sign/fixture.jpg";
const credentials = { kind: "web" as const, cookies: [{ name: "pt_key", value: "synthetic",
  domain: ".jd.com", path: "/", isSecure: true, isHTTPOnly: true, isSessionOnly: false }] };

function setup(t: test.TestContext) {
  memory.clear();
  resetJdExpressCacheForTest();
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  savePlatformLogin("jingdong", "", credentials, "synthetic");
  const row: Shipment = {
    identity: { id: "fixture", bindingSource: null, sourceOwner: "manual", sourceId: bill, phoneTail: "",
      courierCode: "JD", companyName: "JD", manuallyAdded: true, createdAtMs: now - 1000 },
    timeline: { provider: "picker", waybill: bill, courierCode: "JD", companyName: "JD", semantic: "DELIVERY",
      statusEventAtMs: now, latestTimeText: "", latestDetail: "Synthetic", tracks: [], successAtMs: now },
    updatedAtMs: now,
  };
  const done: Shipment = { ...row, timeline: { ...row.timeline, semantic: "COMPLETED" } };
  const state = {
    row, done, checks: 0, writes: 0, reads: 0, readFails: false, writeFails: false, downloadFails: false, staff: {} as unknown,
    respond: async () => Response.json({ data: photo }),
    advance: (ms: number) => { now += ms; },
  };
  const previousImage = globalThis.UIImage;
  const previousFiles = globalThis.FileManager;
  Object.assign(globalThis, {
    UIImage: { fromData: (data: { corrupt?: boolean }) => data.corrupt ? null : ({ width: 10, height: 10, preparingThumbnail: () => null }) },
    FileManager: { ...previousFiles, temporaryDirectory: "/fixture", createDirectory: async () => {},
      readAsDataSync: (path: string) => {
        state.reads++;
        if (state.readFails) throw new Error("temporarily unavailable");
        return memory.get("file:" + path);
      },
      writeAsData: async (path: string, bytes: unknown) => {
        if (state.writeFails) throw new Error("disk full");
        state.writes++;
        memory.set("file:" + path, bytes);
      } },
  });
  t.after(() => {
    Object.assign(globalThis, { UIImage: previousImage, FileManager: previousFiles });
    resetJdExpressCacheForTest();
    memory.clear();
  });
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.endsWith("/searchOrderNew")) return Response.json({ packageReceiveData: { orderInfos: [{
      baseOrderInfo: { customOrderNo: bill }, goodsInfos: [{ goodsName: "Fixture" }],
      shipmentInfo: { extendProps: { signVerifyCode: "1234" } },
    }] } });
    if (url.endsWith("/queryStaffInfoFromTrace")) return Response.json({ data: state.staff });
    if (url.endsWith("/getSignImageOssUrlWithPin")) {
      state.checks++;
      return state.respond();
    }
    assert.equal(url, photo);
    return { ok: !state.downloadFails, headers: new Headers({ "content-type": "image/jpeg" }),
      data: async () => ({ size: 8 }) };
  });
  return state;
}

test("a failed first completed-state photo read never consumes the delivery cooldown exception", async t => {
  const state = setup(t);
  const { row, done } = state;
  assert.equal((await refreshJdEnhancement(row))?.signCode, "1234");
  const success = state.respond;
  for (const failure of [
    async () => { throw new Error("offline"); },
    async () => new Response("", { status: 503 }),
    async () => new Response("invalid"),
    async () => Response.json({ success: false, data: "" }),
    async () => Response.json({ code: 500, data: null }),
    async () => Response.json({ error: "busy", data: null }),
    async () => Response.json({ data: "https://invalid.example/photo.jpg" }),
    async () => Response.json({ data: [] }),
  ]) {
    const before = state.checks;
    state.respond = failure;
    await refreshJdEnhancement(done);
    assert.equal(state.checks, before + 1);
    resetJdExpressCacheForTest();
    assert.equal(readCachedJdEnhancement(done)?.productName, "Fixture");
  }
  state.respond = success;
  state.downloadFails = true;
  await refreshJdEnhancement(done);
  state.downloadFails = false;
  state.writeFails = true;
  await refreshJdEnhancement(done);
  state.writeFails = false;
  assert.equal((await refreshJdEnhancement(done))?.hasSignPhoto, true);
  await refreshJdEnhancement(done, undefined, true);
  assert.equal(state.checks, 11);
  assert.equal(state.writes, 1);
});

test("concurrent completed reads share one photo and release invalidated attempts", async t => {
  const state = setup(t);
  await refreshJdEnhancement(state.row);
  let active = true;
  const first = refreshJdEnhancement(state.done, undefined, false, () => active);
  active = false;
  const second = refreshJdEnhancement(state.done);
  const third = refreshJdEnhancement(state.done);
  assert.equal(await first, null);
  assert.equal((await second)?.hasSignPhoto, true);
  assert.equal((await third)?.hasSignPhoto, true);
  assert.equal(state.checks, 2);
  assert.equal(state.writes, 1);
});

test("a cold read preserves independently verified fields while the photo remains retryable", async t => {
  const state = setup(t);
  state.writeFails = true;
  await refreshJdEnhancement(state.done);
  resetJdExpressCacheForTest();
  assert.equal(readCachedJdEnhancement(state.done)?.productName, "Fixture");
  state.writeFails = false;
  assert.equal((await refreshJdEnhancement(state.done))?.hasSignPhoto, true);
  assert.equal(state.checks, 2);
  assert.equal(state.writes, 1);
});

test("a malformed staff response and an evicted image cannot suppress a completed parcel's photo", async t => {
  const state = setup(t);
  state.staff = [];
  await refreshJdEnhancement(state.done);
  assert.equal(state.checks, 0);
  state.staff = {};
  assert.equal((await refreshJdEnhancement(state.done))?.hasSignPhoto, true);
  resetJdExpressCacheForTest();
  for (const key of memory.keys()) if (key.startsWith("file:/fixture/pipi-sign-images/")) memory.delete(key);
  assert.equal(readCachedJdEnhancement(state.done)?.hasSignPhoto, false);
  assert.equal((await refreshJdEnhancement(state.done))?.hasSignPhoto, true);
  assert.equal(state.checks, 2);
});

test("401 holds the account for ten minutes, a confirmed empty response rests for thirty", async t => {
  const state = setup(t);
  await refreshJdEnhancement(state.row);
  state.respond = async () => new Response("", { status: 401 });
  await refreshJdEnhancement(state.done);
  state.advance(599_999);
  await refreshJdEnhancement(state.done);
  assert.equal(state.checks, 1);
  state.advance(1);
  state.respond = async () => Response.json({ data: null, error: "false" });
  await refreshJdEnhancement(state.done);
  resetJdExpressCacheForTest();
  state.advance(1_799_999);
  await refreshJdEnhancement(state.done);
  assert.equal(state.checks, 2);
  state.advance(1);
  await refreshJdEnhancement(state.done);
  assert.equal(state.checks, 3);
});

function files() {
  return [...memory.keys()].filter(key => key.startsWith("file:/fixture/pipi-sign-images/"));
}

test("pull refresh validates the original even with a warm thumbnail, without replacing unreadable files", async t => {
  const state = setup(t);
  await refreshJdEnhancement(state.done);
  assert.ok(loadCachedJdSignPhoto(state.done));
  const [file] = files();
  state.readFails = true;
  await refreshJdEnhancement(state.done, undefined, true);
  assert.equal(state.checks, 1);
  state.readFails = false;
  assert.ok(loadCachedJdSignPhoto(state.done, true));
  memory.set(file, { size: 8, corrupt: true });
  await refreshJdEnhancement(state.done, undefined, true);
  assert.equal(state.checks, 2);
  assert.ok(loadCachedJdSignPhoto(state.done, true));
  memory.delete(file);
  assert.equal(loadCachedJdSignPhoto(state.done), null);
  await refreshJdEnhancement(state.done);
  assert.equal(state.checks, 3);
});

test("a cold corrupt photo stays retryable even after a failed repair", async t => {
  const state = setup(t);
  await refreshJdEnhancement(state.done);
  resetJdExpressCacheForTest();
  memory.set(files()[0], { size: 8, corrupt: true });
  assert.equal(loadCachedJdSignPhoto(state.done), null);
  assert.equal(readCachedJdEnhancement(state.done)?.hasSignPhoto, false);
  state.downloadFails = true;
  await refreshJdEnhancement(state.done);
  assert.equal(state.checks, 2);
  assert.equal(readCachedJdEnhancement(state.done)?.productName, "Fixture");
  state.downloadFails = false;
  await refreshJdEnhancement(state.done);
  assert.equal(state.checks, 3);
  assert.ok(loadCachedJdSignPhoto(state.done, true));
});

test("receipt thumbnails evict the least recently viewed image and reload it from disk", async t => {
  const state = setup(t);
  const rows = Array.from({ length: 33 }, (_, i) => ({
    ...state.done, identity: { ...state.done.identity, id: "photo-" + i },
  }));
  for (const row of rows.slice(0, 32)) await refreshJdEnhancement(row);
  assert.ok(loadCachedJdSignPhoto(rows[0]));
  await refreshJdEnhancement(rows[32]);
  const before = state.reads;
  assert.ok(loadCachedJdSignPhoto(rows[0]));
  assert.equal(state.reads, before);
  assert.ok(loadCachedJdSignPhoto(rows[1]));
  assert.equal(state.reads, before + 1);
  assert.equal(state.checks, 33);
});

test("metadata retention keeps the latest 256 rows, retires reused rows and follows the JD session", async t => {
  const state = setup(t);
  const count = () => Object.keys(Storage.get("pipi.jdExpressEnhancement.v1") ?? {}).length;
  const rows = Array.from({ length: 257 }, (_, i) => ({
    ...state.done, identity: { ...state.done.identity, id: "receipt-" + i },
  }));
  for (const row of rows) {
    state.advance(1);
    await refreshJdEnhancement(row);
  }
  assert.equal(count(), 256);
  assert.equal(files().length, 256);
  assert.equal(readCachedJdEnhancement(rows[0]), null);
  const latest = rows[256];
  const reused = { ...latest, waybillReuseAtMs: Date.now() };
  await refreshJdEnhancement(reused);
  assert.equal(readCachedJdEnhancement(latest), null);
  assert.ok(loadCachedJdSignPhoto(rows[1]));
  const generation = platformSession("jingdong")!.generation;
  saveJdNickname(generation, "Synthetic");
  assert.ok(loadCachedJdSignPhoto(reused));
  assert.equal(count(), 256);
  assert.equal(savePlatformLogin("jingdong", generation, credentials, "new-session"), true);
  assert.equal(readCachedJdEnhancement(reused), null);
  assert.equal(count(), 0);
  assert.equal(files().length, 0);
});

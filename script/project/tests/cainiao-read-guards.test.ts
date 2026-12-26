import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { memory } from "./state-storage-mock";
import type { Shipment } from "../models";
import { platformSession, savePlatformLogin } from "../services/platform-accounts";
import { cainiaoReadPaused, cainiaoVerificationUrl, readCainiao, readCainiaoProfileNickname,
  CAINIAO_RECIPIENT_LIST } from "../services/platform-wire";
import { fillCainiaoGoods, goodsDue, readCainiaoDetail } from "../services/cainiao-goods";
import { refreshParcelDetailFields } from "../services/parcel-detail-fields";
import { emptyState, loadState, saveState, visibleShipments } from "../services/storage";

const bill = "YT000000004321";
const image = "https://img.alicdn.com/fixture.jpg";
const cookie = { name: "cookie2", domain: ".taobao.com", path: "/", isHTTPOnly: true, isSecure: true,
  isSessionOnly: false, value: "synthetic" };
const response = (result: unknown) => Response.json({ ret: ["SUCCESS"], data: { result } });
const challenge = "https://sec.taobao.com/punish/fixture";
const read = (session: NonNullable<ReturnType<typeof platformSession>>) => readCainiao(session, CAINIAO_RECIPIENT_LIST, {});
const open = () => refreshParcelDetailFields(visibleShipments(loadState())[0], () => true, loadState, undefined, true);

function setup(t: test.TestContext) {
  memory.clear();
  const previousCrypto = globalThis.Crypto;
  Object.assign(globalThis, { Crypto: { ...previousCrypto,
    md5: (s: string) => ({ toHexString: () => createHash("md5").update(s).digest("hex") }) } });
  t.after(() => { Object.assign(globalThis, { Crypto: previousCrypto }); memory.clear(); });
  const timeMs = Date.UTC(2026, 11, 26, 2);
  const timeText = "2026-12-26 10:00:00";
  let now = timeMs + 1000;
  t.mock.method(Date, "now", () => now);
  const login = (generation: string, id: string) => {
    assert.ok(savePlatformLogin("cainiao", generation,
      { kind: "web", cookies: [cookie, { ...cookie, name: "unb", value: id }] }, id));
    return platformSession("cainiao")!;
  };
  const session = login("", "fixture");
  const parcel: Shipment = {
    identity: { id: "fixture", bindingSource: null, sourceOwner: "manual", sourceId: bill, phoneTail: "",
      courierCode: "YTO", companyName: "YTO", manuallyAdded: true, sourceProvider: "cainiao", createdAtMs: now - 20_000 },
    timeline: { provider: "picker", waybill: bill, courierCode: "YTO", companyName: "YTO", semantic: "WAITING_PICKUP",
      statusEventAtMs: timeMs, latestTimeText: timeText, latestDetail: "Synthetic",
      tracks: [{ timeMs, timeText, detail: "Synthetic", statusCode: "", raw: {} }], successAtMs: timeMs },
    updatedAtMs: timeMs,
  };
  saveState({ ...emptyState(), shipments: [parcel] }, now);
  const row = visibleShipments(loadState())[0];
  assert.ok(row, "the synthetic parcel must survive the storage round-trip");
  return { row, session, login, advance: (ms: number) => { now += ms; } };
}

test("a challenge blocks token retries, later reads and profile reads until account replacement", async t => {
  const { session, advance, login } = setup(t);
  const fetch = t.mock.method(globalThis, "fetch", async () => Object.assign(Response.json({
    ret: ["FAIL_SYS_TOKEN_EXPIRED", "USER_VALIDATE"], data: { url: challenge },
  }), { cookies: [{ ...cookie, name: "_m_h5_tk", value: "updated_1999999999999" }] }));
  await assert.rejects(read(session), /verification/);
  assert.equal(fetch.mock.callCount(), 1);
  advance(86_400_000);
  assert.ok(cainiaoReadPaused(session.generation));
  assert.equal(cainiaoVerificationUrl(session.generation), challenge);
  await assert.rejects(read(session), /verification/);
  await assert.rejects(readCainiaoProfileNickname(session), /verification/);
  assert.equal(fetch.mock.callCount(), 1);
  const next = login(session.generation, "next");
  assert.equal(cainiaoVerificationUrl(session.generation), "");
  fetch.mock.mockImplementation(async () => response([]));
  await read(next);
  assert.equal(fetch.mock.callCount(), 2);
});

test("an older in-flight success cannot release the same account's verification challenge", async t => {
  const { session } = setup(t);
  let complete!: (value: Response) => void;
  const pending = new Promise<Response>(resolve => { complete = resolve; });
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => ++calls === 1 ? pending :
    Response.json({ ret: ["RGV587_ERROR"], data: { url: challenge } }));
  const old = read(session);
  await assert.rejects(read(session), /verification/);
  complete(response([]));
  await assert.rejects(old, /verification/);
  assert.equal(cainiaoVerificationUrl(session.generation), challenge);
  assert.equal(calls, 2);
});

test("a rate limit still expires after exactly one minute", async t => {
  const { session, advance } = setup(t);
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ ret: ["FAIL_SYS_FLOW_LIMIT"], data: {} }, { status: 429 }));
  await assert.rejects(read(session), /unavailable/);
  advance(59_999);
  await assert.rejects(read(session), /unavailable/);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(cainiaoVerificationUrl(session.generation), "");
  advance(1);
  fetch.mock.mockImplementation(async () => response([]));
  await read(session);
  assert.equal(fetch.mock.callCount(), 2);
});

test("the transport fallback refuses unrelated, ambiguous and empty carriers before requesting traces", async t => {
  const { row, session } = setup(t);
  const wrong = { mailNo: "YT000000003333", tpCode: "OTHER" };
  const match = { mail_no: bill.toLowerCase(), tpCode: "YTO" };
  let carrier: unknown;
  const traces: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string) => {
    const url = new URL(input);
    const api = url.searchParams.get("api")!;
    if (api.endsWith("mailNo.get")) throw new Error("offline");
    if (api.endsWith("queryCpByMailNo")) return response(carrier);
    traces.push(JSON.parse(url.searchParams.get("data")!).cpCode);
    return response([{ mailNo: bill, packageItems: [{ itemPic: image }] }]);
  });
  for (carrier of [wrong, [wrong], [wrong, { tpCode: "YTO" }], [match, match], [{ mailNo: bill, tpCode: " " }]]) {
    await open();
    assert.deepEqual(traces, []);
    assert.ok(goodsDue(row, session));
  }
  carrier = [wrong, match];
  await open();
  assert.deepEqual(traces, ["YTO"]);
  assert.equal(loadState().shipments[0].platformFields?.cainiaoImage?.url, image);
});

test("discarded responses, interrupted batches and expired leases leave goods immediately retryable", async t => {
  const { row, session, advance } = setup(t);
  let active = true;
  let respond: () => Response;
  t.mock.method(globalThis, "fetch", async () => respond());
  for (respond of [
    () => response([{ mailNo: "YT000000000000", packageItems: [] }]),
    () => response([{ mailNo: bill, packageItems: "invalid" }]),
    () => response([{ mailNo: bill, packageItems: [{ itemPic: "https://invalid.example/x" }] }]),
    () => { throw new Error("offline"); },
    () => { active = false; return response([{ mailNo: bill, packageItems: [] }]); },
    () => { advance(90_001); return response([{ mailNo: bill, packageItems: [{ itemPic: image }] }]); },
  ]) {
    active = true;
    await fillCainiaoGoods(session, () => {}, () => active);
    assert.ok(goodsDue(row, session));
    assert.equal(loadState().shipments[0].platformFields?.cainiaoImage, undefined);
  }
  respond = () => response([{ mailNo: bill, packageItems: [{ itemPic: image }] }]);
  await fillCainiaoGoods(session, () => {}, () => true);
  assert.equal(loadState().shipments[0].platformFields?.cainiaoImage?.url, image);
});

test("only confirmed missing goods after a completed read can own the daily cooldown", async t => {
  const { row, session, advance } = setup(t);
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    response([{ mailNo: bill, packageItems: [{ goodsName: "Synthetic" }] }]));
  await assert.rejects(readCainiaoDetail(row, session, () => true, undefined, () => {
    throw new Error("write failed");
  }), /write failed/);
  assert.ok(goodsDue(row, session));
  await open();
  assert.equal(loadState().shipments[0].platformFields?.title?.text, "Synthetic");
  assert.equal(fetch.mock.callCount(), 4);
  advance(86_399_999);
  assert.equal(goodsDue(row, session), false);
  advance(1);
  assert.ok(goodsDue(row, session));
});

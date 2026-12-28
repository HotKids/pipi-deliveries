import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { memory } from "./state-storage-mock";
import { clearDiagnostics, diagnosticText, readDiagnostics, setDiagnosticsEnabled, writeDiagnostic } from "../services/logger";
import { GatewayError } from "../services/gateway";
import { platformSession, savePddPhoneTails, savePlatformLogin } from "../services/platform-accounts";
import { queryKdniaoShipment, queryManualForSource } from "../services/manual-query";

// User 2026-10-02 「补：全不对时提示重新输入」: the Worker gives a KDNiao phone-tail rejection the code
// `phone_verification_required`. A rejected tail moves on to the next one; only when every tail was
// rejected does the query ask for the tail again. Synthetic waybill and tails.
const NOW = Date.UTC(2026, 9, 2, 8, 0, 0);
const WAYBILL = "SF0000000000001";

function rejection() {
  return new GatewayError("请输入 4 位手机尾号", 200, "phone_verification_required");
}

function success() {
  return {
    success: true,
    state: "2",
    logisticCode: WAYBILL,
    shipperCode: "SF",
    traces: [{ acceptTime: "2026-10-01 09:00:00", acceptStation: "快件已揽收", action: "1" }],
  };
}

{
  const tried: string[] = [];
  const shipment = await queryKdniaoShipment({
    waybill: WAYBILL, rawCourierCode: "SF", phoneTail: "1111", phoneTails: ["2222", "3333"],
    dependencies: { now: () => NOW, post: async (_path, payload) => {
      tried.push(String(payload.phone));
      if (payload.phone !== "3333") throw rejection();
      return success();
    } },
  });
  assert.deepEqual(tried, ["1111", "2222", "3333"], "a rejected tail moves on to the next one");
  assert.equal(shipment.timeline.provider, "kdniao");
  assert.equal(shipment.identity.phoneTail, "1111", "tracking does not replace an explicit tail with a trial candidate");
}

{
  const tried: string[] = [];
  await assert.rejects(queryKdniaoShipment({
    waybill: WAYBILL, rawCourierCode: "SF", phoneTail: "1111", phoneTails: ["2222"],
    dependencies: { now: () => NOW, post: async (_path, payload) => {
      tried.push(String(payload.phone));
      throw rejection();
    } },
  }), (error: unknown) => error instanceof Error
    && error.message === "手机尾号不正确，请重新输入"
    && (error as { needsPhoneTail?: boolean }).needsPhoneTail === true,
  "every tail rejected: ask for the tail again");
  assert.deepEqual(tried, ["1111", "2222"]);
}

{
  const tried: string[] = [];
  await assert.rejects(queryKdniaoShipment({
    waybill: WAYBILL, rawCourierCode: "SF", phoneTail: "1111", phoneTails: ["2222"],
    dependencies: { now: () => NOW, post: async (_path, payload) => {
      tried.push(String(payload.phone));
      throw new GatewayError("查询失败", 200, "upstream_business_error");
    } },
  }), (error: unknown) => error instanceof GatewayError
    && error.gatewayCode === "upstream_business_error",
  "another KDNiao failure is not a tail problem");
  assert.deepEqual(tried, ["1111"], "another failure stops at the first tail, as before");
}

{
  const tried: string[] = [];
  const shipment = await queryKdniaoShipment({
    waybill: WAYBILL, rawCourierCode: "SF", phoneTails: ["2222"],
    dependencies: { now: () => NOW, post: async (_path, payload) => {
      tried.push(String(payload.phone));
      return success();
    } },
  });
  assert.deepEqual(tried, [""], "a no-tail query precedes all bound candidates");
  assert.equal(shipment.identity.phoneTail, "", "a no-tail result does not acquire a bound phone");
}

{
  const tried: string[] = [];
  const shipment = await queryKdniaoShipment({
    waybill: WAYBILL, rawCourierCode: "SF", phoneTails: ["2222"],
    dependencies: { now: () => NOW, post: async (_path, payload) => {
      tried.push(String(payload.phone));
      if (!payload.phone) throw rejection();
      return success();
    } },
  });
  assert.deepEqual(tried, ["", "2222"], "an explicit upstream requirement permits the bound retry");
  assert.equal(shipment.identity.phoneTail, "", "cached tracking cannot prove a candidate's ownership");
}

{
  const tried: string[] = [];
  const shipment = await queryKdniaoShipment({
    waybill: WAYBILL, rawCourierCode: "SF", phoneTails: [],
    dependencies: { now: () => NOW, post: async (_path, payload) => {
      tried.push(String(payload.phone));
      return success();
    } },
  });
  assert.deepEqual(tried, [""], "no bindings must not block a no-tail query");
  assert.equal(shipment.timeline.provider, "kdniao");
}

for (const reason of ["手机端查询服务暂不可用", "手机端查询服务错误", "请求签名校验失败", "查询失败"]) {
  const tried: string[] = [];
  await assert.rejects(queryKdniaoShipment({
    waybill: WAYBILL, rawCourierCode: "SF", phoneTails: ["2222"],
    dependencies: { now: () => NOW, post: async (_path, payload) => {
      tried.push(String(payload.phone));
      return { success: false, reason };
    } },
  }), (error: unknown) => error instanceof Error
    && (error as { needsPhoneTail?: boolean }).needsPhoneTail === false);
  assert.deepEqual(tried, [""], "generic failures do not try bound phone candidates");
}

for (const reason of ["收寄件人手机号后四位校验不通过", "手机尾号校验失败"]) {
  const tried: string[] = [];
  const shipment = await queryKdniaoShipment({
    waybill: WAYBILL, rawCourierCode: "SF", phoneTails: ["1111", "2222"],
    dependencies: { now: () => NOW, post: async (_path, payload) => {
      tried.push(String(payload.phone));
      if (!payload.phone) return { success: false, reason: "请输入手机尾号" };
      if (payload.phone === "1111") return { success: false, reason };
      return success();
    } },
  });
  assert.deepEqual(tried, ["", "1111", "2222"], "explicit phone validation rejection permits the next candidate");
  assert.equal(shipment.identity.phoneTail, "", "a successful trial still cannot assign the phone identity");
}

{
  const tried: string[] = [];
  const shipment = await queryKdniaoShipment({
    waybill: WAYBILL, rawCourierCode: "SF", phoneTails: ["2222"],
    dependencies: { now: () => NOW, post: async (_path, payload) => {
      tried.push(String(payload.phone));
      if (!payload.phone) return { ...success(), traces: [], reason: "CustomerName is required" };
      return success();
    } },
  });
  assert.deepEqual(tried, ["", "2222"]);
  assert.equal(shipment.identity.phoneTail, "");
}

{
  const tried: string[] = [];
  const shipment = await queryKdniaoShipment({
    waybill: WAYBILL, rawCourierCode: "SF", phoneTails: ["2222"],
    dependencies: { now: () => NOW, post: async (_path, payload) => {
      tried.push(String(payload.phone));
      return { ...success(), traces: [] };
    } },
  });
  assert.deepEqual(shipment.timeline.tracks, []);
  assert.equal(shipment.identity.phoneTail, "");
  assert.deepEqual(tried, [""], "an empty result alone is not a request for phone verification");
}

{
  memory.clear();
  setDiagnosticsEnabled(true);
  const attempts = () => readDiagnostics().filter(e => e.event === "manual.kdniao.request").reverse();
  const tried: string[] = [];
  await queryKdniaoShipment({
    waybill: WAYBILL, rawCourierCode: "SF", phoneTails: ["1111", "1111", "2222", "3333"],
    diagnosticFlowId: "synthetic-suffix",
    dependencies: { post: async (_path, payload) => {
      tried.push(String(payload.phone));
      if (!payload.phone) throw rejection();
      if (payload.phone === "1111") return { success: false, reason: "phone mismatch" };
      return success();
    } },
  });
  assert.deepEqual(tried, ["", "1111", "2222"]);
  assert.deepEqual(attempts().map(({details: d}) => [d.flowId, d.phoneTailIncluded, d.phoneTailSource, d.phoneTailRetryCount]), [
    ["synthetic-suffix", false, "none", 0], ["synthetic-suffix", true, "pipi_binding", 1],
    ["synthetic-suffix", true, "pipi_binding", 2],
  ]);
  assert.doesNotMatch(diagnosticText(), /(?:phone(?:Tail)?|phoneTails)=(1111|2222|3333)/);
  clearDiagnostics();
  const failure = new Error("sensitive-1111");
  await assert.rejects(queryKdniaoShipment({ waybill: WAYBILL, rawCourierCode: "SF",
    phoneTail: "1111", phoneTails: ["1111", "2222"], dependencies: { post: async () => { throw failure; } },
  }), error => error === failure);
  assert.deepEqual(attempts().map(({details: d}) => [d.phoneTailSource, d.phoneTailRetryCount]), [["parcel", 0]]);
  assert.ok(!diagnosticText().includes("sensitive-1111"));
  Object.assign(globalThis, { UUID: { string: randomUUID } });
  assert.ok(savePlatformLogin("pinduoduo", "", { kind: "web", cookies: [{
    name: "PDDAccessToken", value: "synthetic-pdd-session", domain: ".pinduoduo.com",
    path: "/", isSecure: true, isHTTPOnly: true, isSessionOnly: true,
  }] }, "synthetic-pdd-account"));
  const { ownerKey, generation } = platformSession("pinduoduo")!;
  savePddPhoneTails(generation, ["2222", "2222", "3333"]);
  const seed = await queryKdniaoShipment({ waybill: WAYBILL, rawCourierCode: "SF",
    dependencies: { now: () => NOW, post: async () => success() } });
  const pddImport = { ownerKey, orderId: "260101-0000000123456", shippingId: "4242" };
  const currentShipment = { ...seed, pddImport };
  clearDiagnostics();
  const sent: string[] = [];
  const imported = await queryManualForSource({ source: "interface5", bindings: [], waybill: WAYBILL, rawCourierCode: "SF",
    currentShipment, fallbackOnly: true, includeKdniaoFallback: true,
    dependencies: { post: async (_path, payload) => { sent.push(String(payload.phone)); return success(); } },
  });
  assert.deepEqual(sent, ["2222"]);
  assert.equal(imported.shipment?.identity.phoneTail, "", "a matching PDD binding is still only a query candidate");
  assert.deepEqual(attempts().map(({details: d}) => [d.phoneTailSource, d.phoneTailRetryCount]), [["pdd_binding", 0]]);
  assert.match(diagnosticText(), /phoneTailSource=pdd_binding/);
  clearDiagnostics();
  const protectedOwner = { ...seed, identity: { ...seed.identity, phoneTail: "1111" },
    pddImport: { ...pddImport, privacyExtension: "0042" } };
  const protectedTried: string[] = [];
  const protectedResult = await queryKdniaoShipment({ waybill: WAYBILL, rawCourierCode: "SF",
    verificationOwner: protectedOwner, phoneTail: "1111", phoneTails: ["2222", "4444", "5555", "6666"],
    dependencies: { post: async (_path, payload) => {
      protectedTried.push(String(payload.phone));
      if (payload.phone !== "4444") throw rejection();
      return success();
    } },
  });
  assert.deepEqual(protectedTried, ["0042", "1111", "2222", "3333", "4444"]);
  assert.equal(protectedResult.identity.phoneTail, "1111");
  assert.deepEqual(attempts().map(entry => entry.details.phoneTailSource),
    ["pdd_privacy", "parcel", "pdd_binding", "pdd_binding", "pipi_binding"]);
  assert.doesNotMatch(diagnosticText(), /(?:phone(?:Tail)?|phoneTails)=(0042|1111|2222|3333|4444)/);
  const pendingTried: string[] = [];
  const pending = await queryManualForSource({ source: "interface5", bindings: [], waybill: WAYBILL, rawCourierCode: "SF",
    verificationOwner: currentShipment, fallbackOnly: true, includeKdniaoFallback: true,
    dependencies: { post: async (_path, payload) => {
      pendingTried.push(String(payload.phone));
      return { ...success(), traces: [] };
    } },
  });
  assert.deepEqual(pendingTried, ["2222"]);
  assert.equal(pending.pending?.phoneTail, "", "an incomplete query cannot persist a binding for the next round");
  const rejected: string[] = [];
  await assert.rejects(queryKdniaoShipment({ waybill: WAYBILL, rawCourierCode: "SF", verificationOwner: currentShipment,
    phoneTails: ["4444", "4444"], dependencies: { post: async (_path, payload) => {
      rejected.push(String(payload.phone));
      throw rejection();
    } },
  }), { needsPhoneTail: true });
  assert.deepEqual(rejected, ["2222", "3333"], "the paid budget stays at one anonymous slot plus one unique binding");
  for (const verificationOwner of [
    { ...seed, pddImport: { ...pddImport, ownerKey: "other" } },
    { ...protectedOwner, identity: { ...protectedOwner.identity, sourceId: "SF0000000000002" },
      timeline: { ...protectedOwner.timeline, waybill: "SF0000000000002" } },
  ]) {
    const tried: string[] = [];
    const result = await queryKdniaoShipment({ waybill: WAYBILL, rawCourierCode: "SF", verificationOwner,
      dependencies: { post: async (_path, payload) => { tried.push(String(payload.phone)); return success(); } },
    });
    assert.deepEqual(tried, [""], "neither another account's binding nor another parcel's extension may be used");
    assert.equal(result.identity.phoneTail, "");
  }
  clearDiagnostics();
  writeDiagnostic("manual.kdniao.request", {
    phoneTailSource: "2222", phoneTailIncluded: "2222", phoneTailRetryCount: "2222", phone: "2222",
  } as never);
  assert.ok(!Object.keys(attempts()[0]?.details ?? {}).some(key => key.startsWith("phone")));
  setDiagnosticsEnabled(false);
}

{
  const tried: string[] = [];
  const seed = await queryKdniaoShipment({ waybill: WAYBILL, rawCourierCode: "SF",
    dependencies: { now: () => NOW, post: async () => success() } });
  const verificationOwner = { ...seed, pddImport: { ownerKey: "synthetic", orderId: "260101-0000000123456",
    shippingId: "4242", privacyExtension: "0042" } };
  const result = await queryKdniaoShipment({ waybill: WAYBILL, rawCourierCode: "SF", verificationOwner,
    phoneTails: ["2222"], dependencies: { now: () => NOW, post: async (_path, body) => {
      tried.push(String(body.phone));
      if (tried.length === 1) throw rejection();
      return success();
    } } });
  assert.deepEqual(tried, ["0042", "2222"]);
  assert.equal(result.identity.phoneTail, "");
}

console.log("KDNiao phone-tail rejection tests passed");

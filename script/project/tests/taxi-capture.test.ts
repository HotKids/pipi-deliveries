import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parcelImageRows, parcelTextRows, type ParcelRow } from "../services/parcel-waybill-ocr";
import { taxiCapture, type TaxiCapture } from "../services/taxi-capture";

const now = Date.parse("2026-10-20T12:35:00+08:00");
const minute = 60_000;
const halfMinute = 30_000;
const plate = "粤BDA0001";
function row(text: string, top: number, size = 35, left = 50, width = 250): ParcelRow {
  return { text, bounds: { left, right: left + width, top, bottom: top + size } };
}
const lines = (...texts: string[]) => texts.map((text, index) => row(text, 50 * index));
const shared = JSON.parse(readFileSync(new URL("./fixtures/taxi-captures.json", import.meta.url), "utf8"));
for (const sample of shared) {
  const result = taxiCapture(lines(...[sample.plate, sample.status, sample.eta].filter(Boolean)), now);
  const action = !result || result === "missing_eta" ? ""
    : result.action === "cancel" ? "CANCEL" : result.payload.state;
  assert.equal(action, sample.expected, sample.name);
}

function published(rows: ParcelRow[], at = now): Extract<TaxiCapture, { action: "publish" }>["payload"] {
  const capture = taxiCapture(rows, at);
  assert.ok(capture && capture !== "missing_eta" && capture.action === "publish");
  return capture.payload;
}

// Vision may split a number and its suffix into three observations on a single line.
const observed = parcelImageRows([
  { content: "司机距您 1.2公里", boundingBox: { x: 0.1, y: 0.85, width: 0.2, height: 0.04 } },
  { content: "３分钟", boundingBox: { x: 0.5, y: 0.85, width: 0.15, height: 0.04 } },
  { content: "粵", boundingBox: { x: 0.1, y: 0.55, width: 0.05, height: 0.04 } },
  { content: "ＢＤＡＯ００１", boundingBox: { x: 0.16, y: 0.55, width: 0.35, height: 0.04 } },
  { content: "· 银", boundingBox: { x: 0.52, y: 0.55, width: 0.08, height: 0.04 } },
  { content: "特惠快车 · 比亚迪e9 4.9分", boundingBox: { x: 0.1, y: 0.49, width: 0.55, height: 0.03 } },
], 1000, 1800);
assert.deepEqual(published(observed), {
  plate, title: plate + " · 银色", vehicle: "特惠快车 · 比亚迪e9", state: "PICKUP",
  pickupStartedAt: now, pickupExpectedAt: now + 3 * minute - halfMinute, arrivalExpectedAt: 0,
  expectedAt: now + 3 * minute - halfMinute, expiresAt: now + 33 * minute - halfMinute, capturedAt: now,
});
const trip = published(lines("司机已接单", "行程中", "距目的地 5 公里 8分钟", "预计 13：02 到达", plate));
assert.deepEqual(trip, {
  plate, title: plate, vehicle: "", state: "IN_TRIP", pickupStartedAt: 0, pickupExpectedAt: 0,
  arrivalExpectedAt: now + 27 * minute + halfMinute, expectedAt: now + 27 * minute + halfMinute,
  expiresAt: now + 42 * minute + halfMinute, capturedAt: now,
});
assert.equal(published(lines("服务中", "抵达时间：00:03", plate),
  Date.parse("2026-10-20T23:57:00+08:00")).expectedAt, Date.parse("2026-10-21T00:03:30+08:00"));
assert.equal(published(lines("前往目的地", "12:29到达", "距目的地 17分钟", plate)).expectedAt, now + 17 * minute - halfMinute);
assert.equal(published(lines("行程中", "12:30 到达", plate)).expectedAt, now - 5 * minute + halfMinute);
assert.equal(published(lines("司机距您 4分钟", "已上车", "距目的地 90分钟", plate)).expectedAt, now + 90 * minute - halfMinute);
assert.equal(published(lines("等待接驾", "1.5公里", "步行 3分钟", "5分钟", "司机正在赶来 1分钟", plate)).expectedAt, now + halfMinute);
assert.equal(published(lines("1.5km 4分钟", plate)).state, "PICKUP");
assert.equal(published(lines("司机正在赶来", "1分钟", plate, "白色·丰田卡罗拉")).title, plate + " · 白色");
assert.equal(published([row("司机距您 7分钟", 0), row(plate, 100), row("· 金", 100, 25, 305)]).title, plate + " · 金色");
const largest = published([row("粤BDA0002", 0, 12), row("司机距您 3分钟", 100), row(plate, 200, 50)]);
assert.equal(largest.plate, plate);
for (const [from, to] of [["奥", "粤"], ["鱼", "鲁"], ["责", "贵"], ["尔", "沪"]]) {
  assert.equal(published(lines("司机距您 2分钟", from + "AB0001")).plate, to + "AB0001");
}
for (const sensitive of ["测试师傅", "乘客甲", "测试公园东门", "测试路100号", "电话 10000000000", "联系司机", "金牌司机"]) {
  const safe = published(lines("司机距您 1分钟", plate, sensitive));
  assert.equal(safe.vehicle, "");
  assert.equal(safe.title, plate);
}
for (const ending of [["行程结束"], ["滴滴专车", "订单已取消"], ["司机", "感谢您的使用"], ["滴滴", "已支付"]]) {
  assert.deepEqual(taxiCapture(lines(...ending, plate), now), { action: "cancel", payload: { plate, capturedAt: now } });
}
for (const evidence of [
  ["司机正在赶来", "您可在 13:00 前免费取消"], ["司机已接单", "到达时间 13:12"],
  ["司机距您 91分钟"], ["司机距您 0分钟"], ["司机正在赶来", "步行 5分钟"],
  ["司机正在赶来", "3分钟内免费取消"], ["滴滴行程中", "预计到达 25:01"], ["滴滴行程中", "抵达 12:29"],
]) {
  assert.equal(taxiCapture(lines(...evidence, plate), now), "missing_eta");
}
for (const other of [
  ["滴滴专车", "司机距您 3分钟"], ["司机", "行程结束"], [plate, "已完成"], [plate, "已取消"],
  [plate, "取消订单"], [plate, "感谢您的使用"], ["滴滴", plate, "5分钟"], ["商品广告", plate, "优惠 3分钟"],
  ["取餐码", "已支付", "滴滴快车", plate], ["美团外卖", "已接单", "1公里 3分钟", plate],
  ["取件码", "司机距您 1分钟", plate], ["行程结束", plate, "粤BDA0002"], ["行程结束", plate + " 粤BDA0002"],
  ["行程结束", "粤BDA00011"], ["行程结束", "粤BDA01"], ["行程结束", "假BDA0001"],
]) assert.equal(taxiCapture(lines(...other), now), undefined, other.join(" "));
assert.equal(taxiCapture(parcelTextRows("滴滴专车\n司机距您3分钟\n" + plate), now), undefined);
for (const invalid of [0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER]) {
  assert.equal(taxiCapture(lines("司机距您 3分钟", plate), invalid), undefined);
}

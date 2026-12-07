import assert from "node:assert/strict";
import { memory, NOW, sha256 } from "./state-storage-mock";
import { activePickupCards, independentPickupContent } from "../services/parcel-pickup";
import { parcelCardArtwork } from "../services/parcel-card-appearance";
import { saveSmsPickupFromIntent } from "../services/parcel-shortcut";
import { completeCurrentParcelCard, loadState } from "../services/storage";

const sample = { kind: "pipi.sms.pickup", station: "欢猫驿站", pickupCode: "062035", pickupLocation: "样例站A02柜" };
const huanmao = saveSmsPickupFromIntent(sample, NOW)!;
const cainiao = saveSmsPickupFromIntent({ ...sample, station: "菜鸟驿站", pickupCode: "4-5-0612", pickupLocation: "样例乙店" }, NOW)!;
assert.equal(saveSmsPickupFromIntent({ ...sample, pickupCode: "" }, NOW), undefined);
assert.equal(saveSmsPickupFromIntent({ ...sample, kind: "unrelated" }, NOW), undefined);
const snapshot = loadState(NOW);
assert.equal(snapshot.shipments.length, 0);
assert.equal(snapshot.pickupCodeRecords?.length, 2);
const choices = activePickupCards(snapshot.shipments, snapshot.pickupCodeRecords);
assert.deepEqual(choices.map(card => [card.title, card.code, card.location]),
  [["欢猫驿站", "062035", "样例站A02柜"], ["菜鸟驿站", "4-5-0612", "样例乙店"]]);
assert.equal(huanmao.record.platform, undefined);
assert.equal(cainiao.record.platform, "cainiao");
assert.ok(huanmao.added && cainiao.added);
assert.deepEqual(parcelCardArtwork(choices[0]!), {
  sticker: { path: "parcel-activity/pipi.png", name: "pipi.png" },
});
assert.equal(parcelCardArtwork(choices[1]!).sticker?.name, "cainiao.png");
assert.deepEqual(saveSmsPickupFromIntent(sample, NOW), { record: huanmao.record, added: false });
assert.deepEqual(saveSmsPickupFromIntent(sample, NOW + 1000), { record: huanmao.record, added: false });
assert.equal(loadState(NOW + 1000).revision, snapshot.revision);
const complete = completeCurrentParcelCard(choices[0]!, NOW + 2000);
assert.equal(complete.pickupCodeRecords?.filter(row => row.completedAtMs).length, 1);
assert.equal(independentPickupContent(complete.pickupCodeRecords![0]!), null);
assert.equal(activePickupCards(complete.shipments, complete.pickupCodeRecords).length, 1);
const replay = saveSmsPickupFromIntent(sample, NOW + 3000);
assert.equal(replay?.added, false);
assert.equal(replay?.record.completedAtMs, NOW + 2000);
assert.equal(loadState(NOW + 3000).pickupCodeRecords?.length, 2);

for (const [station, title] of [["样例便利", "样例便利"], ["", "取件码"], [undefined, "取件码"]] as const) {
  memory.clear();
  const payload = { ...sample, station, pickupLocation: "样例北门服务台" };
  assert.equal(saveSmsPickupFromIntent(payload, NOW)?.added, true);
  const state = loadState(NOW);
  const [card] = activePickupCards(state.shipments, state.pickupCodeRecords);
  assert.equal(card?.title, title);
  assert.equal(card?.location, payload.pickupLocation);
  assert.equal(parcelCardArtwork(card!).sticker?.name, "pipi.png");
  assert.equal(saveSmsPickupFromIntent({ ...payload, station: "另一个签名" }, NOW + 1000)?.added, false);
}

const oneDay = 86_400_000;
memory.clear();
const formatted = saveSmsPickupFromIntent({ ...sample, pickupCode: "７－Ａ－０１２３" }, NOW);
assert.equal(formatted?.added, true);
assert.equal(formatted?.record?.code, "７－Ａ－０１２３");
assert.equal(saveSmsPickupFromIntent({ ...sample, pickupCode: "7a0123" }, NOW + 1)?.added, false);
assert.equal(saveSmsPickupFromIntent({ ...sample, pickupCode: "7—a_0123" }, NOW + 2)?.added, false);
assert.equal(saveSmsPickupFromIntent({ ...sample, pickupCode: "——" }, NOW + 3), undefined);
const site = { ...sample, pickupLocation: "样例纸鸢园 收发驿站 3号柜 C04智能柜" };
const alias = { ...sample, station: "菜鸟驿站", pickupLocation: "菜鸟驿站（样例纸鸢园）" };
memory.clear();
const first = saveSmsPickupFromIntent(site, NOW)!;
const nextDay = saveSmsPickupFromIntent(alias, NOW + oneDay)!;
assert.deepEqual(nextDay, { added: false, record: first.record },
  "the first active card survives alternate names, missing cabinet details, another sender and another day");
const active = loadState(NOW + oneDay);
assert.equal(active.pickupCodeRecords?.length, 1);
completeCurrentParcelCard(activePickupCards(active.shipments, active.pickupCodeRecords)[0]!, NOW + oneDay + 1000);
const sameDay = saveSmsPickupFromIntent(alias, NOW + oneDay + 2000)!;
assert.equal(sameDay.added, false);
assert.equal(sameDay.record.completedAtMs, NOW + oneDay + 1000);
assert.equal(saveSmsPickupFromIntent(site, NOW + 2 * oneDay)?.added, true, "a completed code can be reissued on a later day");

for (const [original, incoming, added] of [
  ["样例银杏路 7 号 青穗小区快递驿站", "青穗小区菜鸟代收点", false],
  ["样例金穗街9号流岚花园", "流岚花园西门菜鸟驿站", false],
  ["流岚花园青禾店", "流岚花园碧泉店", true],
  ["样例云帆园9号柜C02智能柜", "样例云帆园９号柜Ｃ０２智能柜", false],
  ["样例云帆园9号柜C02智能柜", "样例云帆园9号柜C03智能柜", true],
  ["样例云帆园9号柜C02智能柜", "样例云帆园9号柜C03", true],
  ["样例青梧路12号云杉园", "样例白槐路12号云杉园", true],
  ["样例云帆园9号柜", "样例云帆园8号柜", true],
  ["样例云帆12号店", "样例云帆13号店", true],
  ["样例云帆园东门店", "样例云帆园西门店", true],
  ["样例紫藤门店", "样例银杏门店", true],
] as const) {
  memory.clear();
  const saved = saveSmsPickupFromIntent({ ...sample, pickupLocation: original }, NOW)!;
  const observed = saveSmsPickupFromIntent({ ...sample, pickupLocation: incoming }, NOW + 1)!;
  assert.equal(observed.added, added, original + " / " + incoming);
  if (!added) assert.equal(observed.record.locationName, saved.record.locationName);
}
memory.clear();
saveSmsPickupFromIntent(site, NOW);
assert.equal(saveSmsPickupFromIntent({ ...alias, pickupCode: "062036" }, NOW + 1)?.added, true);

const original = first.record;
const legacy = {
  ...loadState(NOW),
  pickupCodeRecords: [original, { ...original, id: "sms:legacy-copy", capturedAtMs: NOW + 1,
    code: original.code, locationName: alias.pickupLocation, smsStationName: undefined, platform: "cainiao" }],
};
memory.clear();
const payload = JSON.stringify(legacy);
Storage.set("pipi_deliveries_state_v1", JSON.stringify({ schema: 3, checksum: sha256(payload), payload }));
const restored = loadState(NOW + 100);
assert.deepEqual(restored.pickupCodeRecords, [original], "the first ordinary read heals pre-upgrade duplicate SMS cards");
assert.equal(saveSmsPickupFromIntent(alias, NOW + 101)?.added, false);
assert.equal(loadState(NOW + 101).pickupCodeRecords?.length, 1);
assert.equal(JSON.parse(JSON.parse(String(Storage.get("pipi_deliveries_state_v1"))).payload).pickupCodeRecords.length, 1);

memory.clear();
const shortNotice = { ...sample, pickupLocation: "样例青禾园" };
const firstAtSite = saveSmsPickupFromIntent(shortNotice, NOW)!;
assert.equal(saveSmsPickupFromIntent({ ...shortNotice, pickupLocation: "样例青禾园3号柜" }, NOW + 1)?.added, false);
assert.equal(saveSmsPickupFromIntent({ ...shortNotice, pickupLocation: "样例青禾园4号柜" }, NOW + 2)?.added, true,
  "a short first SMS cannot absorb two later notices that name different cabinets");
assert.equal(loadState(NOW + 2).pickupCodeRecords?.length, 2);
assert.equal(loadState(NOW + 2).pickupCodeRecords?.find(r => r.id === firstAtSite.record.id)?.locationName, shortNotice.pickupLocation);

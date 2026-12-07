import assert from "node:assert/strict";
import { NOW } from "./state-storage-mock";
import { activePickupCards, independentPickupContent } from "../services/parcel-pickup";
import { parcelCardArtwork } from "../services/parcel-card-appearance";
import { saveSmsPickupFromIntent } from "../services/parcel-shortcut";
import { completeCurrentParcelCard, loadState } from "../services/storage";

const sample = { kind: "pipi.sms.pickup", station: "欢猫驿站", pickupCode: "062035", pickupLocation: "样例站A02柜" };
const huanmao = saveSmsPickupFromIntent(sample, NOW)!;
const cainiao = saveSmsPickupFromIntent({ ...sample, station: "菜鸟驿站", pickupCode: "4-5-0612", pickupLocation: "样例乙店" }, NOW)!;
assert.equal(saveSmsPickupFromIntent({ ...sample, station: "其他" }, NOW), undefined);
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

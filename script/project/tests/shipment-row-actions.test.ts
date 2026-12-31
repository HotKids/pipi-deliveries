import assert from "node:assert/strict";
import { stripTypeScriptTypes } from "node:module";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// One operation, one implementation (user decision 2026-09-04). PhoneManagerPage already had a
// working swipe-to-delete: rows inside a Section, the swipe action calling a page handler, and the
// page confirming with Dialog.confirm. Every attempt to give the express list its own mechanism
// failed — a row-hosted confirmationDialog ended the script session, a page-hosted one anchored to
// the page, and the imperative Dialog APIs appeared to throw. The list's rows were loose children
// of the List, mixed with a Section and a trailing VStack, which breaks SwiftUI row identity.
const projectDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path: string) => readFile(resolve(projectDir, path), "utf8");
const rowSource = await read("components/ShipmentRow.tsx");
const homeSource = await read("pages/HomePage.tsx");
const detailSource = await read("pages/DetailPage.tsx");
const phoneSource = await read("pages/PhoneManagerPage.tsx");

assert.match(rowSource, /<CourierIcon\b/);
assert.match(rowSource, /listRowInsets=\{0\}/);
assert.match(rowSource, /const ROW_ICON_SIZE = 48;/);
assert.match(rowSource, /<CourierIcon\b[^]*?size=\{ROW_ICON_SIZE\}\s*\/>\s*<VStack alignment="leading" spacing=\{4\}\s+frame=\{\{ maxWidth: "infinity", minHeight: ROW_ICON_SIZE \}\} padding=\{\{ vertical: 18 \}\}\s+overlay=\{props\.hasPreviousRow/,
  "the divider shares the text column and the old 10 + 8 points of vertical space, even for rows shorter than the logo");
assert.match(homeSource, /<Section listSectionMargins=\{0\}[^>]*>\s*<ForEach data=\{observableItems\}/,
  "the parcel section clears the system margins before using the filter bar edges");
assert.match(rowSource, /import \{ ROOT_PAGE_MARGIN \} from "\.\/RootPageHeader"/);
assert.match(rowSource, /<HStack\s+[^>]*?padding=\{\{[^}]*horizontal: Number\.parseInt\(Device\.systemVersion, 10\) >= 26 \? ROOT_PAGE_MARGIN : 0/,
  "the full row shares the header margin only where section margins can be cleared");
assert.match(rowSource, /<Spacer \/>\s*<HStack alignment="center" spacing=\{6\}>\s*\{eventTime \? \(\s*<Text[^>]*multilineTextAlignment="trailing">\s*\{eventTime\}\s*<\/Text>\s*\) : null\}\s*\{shipmentSourceIcon\(shipmentSource\(item\)\)\}\s*<\/HStack>/,
  "the platform icon follows the trailing timestamp by six points and remains visible without a time");
assert.doesNotMatch(rowSource, /deferArtwork/, "the carrier logo is available on the row's first render");
const courierIconSource = await read("components/CourierIcon.tsx");
assert.match(courierIconSource, /artwork=\{bundledImage\(`couriers\/\$\{icon\}\.png`\)\}/);
assert.doesNotMatch(courierIconSource, /useBundledImage|DeferredCourierIcon/);
assert.match(courierIconSource, /<Image image=\{artwork\}\s+resizable scaleToFit frame=\{\{ width: 16, height: 16 \}\} clipShape=\{iconTileShape\(16\)\}/,
  "the source artwork uses the 16 point detail tile");
assert.match(detailSource, /shipmentSourceIcon\(detailSource\)/, "detail and list use the same source icon");
assert.match(detailSource, /\{formatCjkSpacing\(withNote\(statusText, pickup\?\.code\)\)\}[\s\S]*?<\/HStack>\s*\{phoneTail \? \(\s*<HStack spacing=\{0\}>\s*<Text font="subheadline">手机尾号：<\/Text>\s*<Text font="subheadline" monospacedDigit>\{phoneTail\}<\/Text>\s*<\/HStack>\s*\) : null\}[\s\S]*?\{waybill\}/,
  "the phone suffix is between the status and waybill and uses the same type style");

// The row carries the swipe action and hands the request to the page — same as the phone row.
assert.match(
  rowSource,
  /trailingSwipeActions=\{\{[\s\S]*?allowsFullSwipe: false,[\s\S]*?title="删除"[\s\S]*?role="destructive"[\s\S]*?action=\{props\.onDelete\}/,
  "the express row uses the same swipe-action shape as PhoneManagerPage",
);
assert.match(
  phoneSource,
  /trailingSwipeActions=\{\{[\s\S]*?allowsFullSwipe: false,/,
  "the reference implementation still looks like this",
);
assert.doesNotMatch(rowSource, /confirmationDialog=/, "the row hosts no presentation");
assert.doesNotMatch(rowSource, /useState/, "the row owns no confirmation state");
assert.doesNotMatch(rowSource, /setTimeout/);

// 右滑签收（用户定 2026-09-06）走同一条路：行只声明手势，动作交回页面。已签收的行不给这个手势。
assert.match(
  rowSource,
  /leadingSwipeActions=\{[\s\S]*?presentationStatus\.semantic === "COMPLETED"[\s\S]*?allowsFullSwipe: false,[\s\S]*?title="签收"[\s\S]*?action=\{props\.onComplete\}/,
  "the sign gesture reuses the delete shape and is withheld from a signed row",
);

// Rows must sit inside a Section: loose rows mixed with a Section and a VStack break row identity.
assert.match(
  homeSource,
  /<Section\b[^>]*>\s*<ForEach data=\{observableItems\} builder=\{\(\{ id, shipment, deleting, completing \}, index\) => \(\s*<ShipmentRow\s*key=\{id\}/,
  "shipment rows must be wrapped in their own Section",
);

const hasPreviousRow = homeSource.match(/<ShipmentRow\b[^]*?hasPreviousRow=\{([^}]+)\}/)?.[1];
assert.ok(hasPreviousRow);
const drawsDivider = new Function("index", `return ${hasPreviousRow};`);
for (const visible of [["a"], ["a", "b", "c"], ["b", "c"], ["c"]]) {
  assert.deepEqual(visible.map((_, index) => drawsDivider(index)), visible.map(id => id !== visible[0]),
    "removing or filtering the first row never leaves a leading divider");
}

// The page confirms with the same imperative alert PhoneManagerPage uses.
assert.match(
  homeSource,
  /async function confirmDelete\(shipment: Shipment\)[\s\S]*?await Dialog\.confirm\(\{[\s\S]*?title: "要删除此快递吗？"[\s\S]*?cancelLabel: "取消",[\s\S]*?confirmLabel: "删除",/,
  "AGENTS §11: the delete copy is one string shared with Pipi's cards/express_list.dart",
);
assert.match(homeSource, /删除后，该快递及其本地物流轨迹将一并移除。/);
assert.match(
  homeSource,
  /if \(!confirmed\) return;\s*remove\(shipment\.identity\.id\);/,
  "a cancelled confirmation must mutate nothing",
);

// 签收的确认同样由页面托管，文案取自三端统一表，取消则什么都不改。
assert.match(
  homeSource,
  /async function confirmComplete\(shipment: Shipment\)[\s\S]*?await Dialog\.confirm\(\{[\s\S]*?title: "要标记为已签收吗？"[\s\S]*?cancelLabel: "取消",[\s\S]*?confirmLabel: "签收",/,
  "the sign confirmation is page-hosted, exactly like the delete one",
);
assert.match(
  homeSource,
  /if \(!confirmed\) return;\s*complete\(shipment\.identity\.id\);/,
  "a cancelled sign confirmation must mutate nothing",
);
assert.match(
  homeSource,
  /performShipmentCompletion\(id\)/,
  "signing goes through the shared mutation service, not a bespoke write",
);
assert.match(homeSource, /EXPRESS_TOAST_COPY\.signed/);
assert.match(homeSource, /EXPRESS_TOAST_COPY\.signFailed/);

// The detail page carries no delete of its own any more.
assert.doesNotMatch(detailSource, /systemName="trash"/);
assert.doesNotMatch(detailSource, /confirmingDelete/);

const feedback = rowSource.match(/^function shipmentSwipeFeedback\([\s\S]*?^\}/m)?.[0];
assert.ok(feedback);
assert.match(rowSource, /simultaneousGesture=\{swipe\.gesture\}/);
assert.match(rowSource, /trailingSwipeActions=\{\{[^]*?onPresentationChanged: swipe\.deletion/);
assert.match(rowSource, /leadingSwipeActions=\{[^]*?onPresentationChanged: swipe\.completion/);

function makeRow(version: number, canDelete = true, canComplete = true) {
  let taps = 0;
  let move: (value: { translation: { width: number; height: number } }) => void;
  let end: () => void;
  const drag = {
    onChanged(fn: typeof move) { move = fn; return this; },
    onEnded(fn: typeof end) { end = fn; return this; },
  };
  const create = new Function("Device", "HapticFeedback", "DragGesture",
    stripTypeScriptTypes(feedback!) + "\nreturn shipmentSwipeFeedback;")(
    { systemVersion: String(version) }, { lightImpact: () => ++taps }, () => drag,
  );
  const result = create(canDelete, canComplete);
  return { ...result, taps: () => taps, move: (width: number, height = 0) => move({ translation: { width, height } }),
    end: () => end() };
}

const native = makeRow(27);
assert.equal(native.gesture, undefined);
native.deletion(false);
native.deletion(true);
native.deletion(true);
native.deletion(false);
assert.equal(native.taps(), 1);
native.completion(true);
native.completion(false);
native.deletion(true);
assert.equal(native.taps(), 3);
const busy = makeRow(27, false, false);
busy.deletion?.(true);
busy.completion?.(true);
assert.equal(busy.taps(), 0);

const drag = makeRow(26);
assert.equal(drag.deletion, undefined);
assert.equal(drag.completion, undefined);
drag.move(-67);
drag.move(-69, 90);
drag.end();
assert.equal(drag.taps(), 0);
drag.move(-68);
drag.move(-90);
drag.move(-42);
drag.move(-80);
assert.equal(drag.taps(), 1);
drag.end();
drag.move(72);
assert.equal(drag.taps(), 2);
const signed = makeRow(26, true, false);
signed.move(90);
signed.end();
assert.equal(signed.taps(), 0);
signed.move(-90);
assert.equal(signed.taps(), 1);
assert.equal(makeRow(26, false, false).gesture, undefined);

console.log("shipment-row-actions tests passed");

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { widgetIdentityText } from "../services/carrier-presentation";

// An outgoing parcel's widgets carry a 寄 tag after the status (owner 2026-12-08: 「差不多样式就是 4*2 小组件前后对调」),
// so the identity line stays 承运商 尾号 without the plain-text " · 寄".
const senderRow = { companyName: "顺丰速运", waybillSuffix: "0361", sender: true };
assert.equal(widgetIdentityText(senderRow), "顺丰速运 0361", "the 4×2 identity line stays 「承运商 尾号」");
assert.equal(widgetIdentityText({ ...senderRow, sender: false }), "顺丰速运 0361");
assert.equal(widgetIdentityText({ companyName: "顺丰速运", waybillSuffix: "0361" }), "顺丰速运 0361",
  "a snapshot saved before the flag existed reads as an incoming parcel");
assert.equal(widgetIdentityText({ ...senderRow, waybillSuffix: "" }), "顺丰速运");

const source = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");

// Both widget sizes keep the tag's status colours, continuous corners and compression resistance.
const tagSource = source("../widget/WidgetSenderTag.tsx");
const shared = source("../components/ExpressCapsule.tsx");
assert.ok(tagSource.includes("reference={props.reference} colors={props.colors} horizontal={SENDER_INSET}"));
assert.ok(tagSource.includes("SENDER_INSET = 3.5"));
for (const marker of [
  'const label = props.status ?? "寄"', 'font={11}', 'fontWeight={props.bold ? "bold" : "medium"}',
  'foregroundStyle={props.colors.foreground}', 'style: props.colors.background',
  'height: props.reference.height, alignment: "center"', 'cornerRadius: 6, style: "continuous"',
  '<ZStack', 'alignment="center"', 'shape: { type: "rect"',
  'fixedSize={{ horizontal: sender, vertical: true }}', 'layoutPriority={sender ? 1 : 0}', 'lineLimit={1}',
]) assert.ok(shared.includes(marker), marker);
assert.doesNotMatch(shared, /\b(?:offset|clipShape)\s*=/, "the rounded background must not move or clip the label");
const { capsuleInk, fitStatusInk } = await import("../services/express-capsule");
const metrics = { width: 60, actualBoundingBoxAscent: 13, actualBoundingBoxDescent: 3,
  fontBoundingBoxAscent: 19, fontBoundingBoxDescent: 5 };
const word = capsuleInk(metrics, 17);
assert.deepEqual(word, { height: 16, width: 60 });
assert.deepEqual(fitStatusInk(word, 90), word);
assert.deepEqual(fitStatusInk(word, 48), { height: 12.8, width: 48 });
assert.deepEqual(fitStatusInk(word, 12), { height: 12, width: 45 });
// A host's font baseline may lie outside the painted line. It must not displace either layer.
assert.deepEqual(capsuleInk({ ...metrics, fontBoundingBoxAscent: 55, fontBoundingBoxDescent: -7 }, 17), word);
assert.deepEqual(capsuleInk({ ...metrics, actualBoundingBoxAscent: Infinity, width: NaN }, 15),
  { height: 15, width: 0 });
assert.deepEqual(capsuleInk({ ...metrics, actualBoundingBoxAscent: 41 }, 15), { height: 15, width: 60 });
assert.doesNotMatch(shared, /117, 117, 117|#616161|#BDBDBD/i, "the neutral gray tag is gone");
const palette = source("../widget/palette.ts");
assert.doesNotMatch(palette, /widgetSenderTagStyle|SENDER_TAG_|senderInkWithGradientFloor/);

// The colours: the 4×2 tag takes the capsule's own style; the 2×2 tag takes the status word's tint.
const { widgetStatusStyle, widgetStatusWordTagStyle } = await import("../widget/palette");
const { statusBadgeFillTint, statusTextTint } = await import("../services/status");
for (const [semantic, label] of [["TRANSIT", "运输中"], ["DELIVERY", "派送中"], ["COMPLETED", "已签收"]] as const) {
  assert.deepEqual(widgetStatusWordTagStyle(semantic, label), {
    background: statusBadgeFillTint(semantic, { label }),
    foreground: statusTextTint(semantic, { label }),
  }, `2×2 ${label}: the tag follows the status word's colour`);
  assert.deepEqual(widgetStatusWordTagStyle(semantic, label).background,
    widgetStatusStyle(semantic, "#3482FF", label).background, `${label}: the same capsule fill on both sizes`);
}
assert.notDeepEqual(widgetStatusWordTagStyle("TRANSIT", "运输中"), widgetStatusWordTagStyle("DELIVERY", "派送中"),
  "different statuses give different tags");

// The tag follows the fitted status and retains its own tint.
const small = source("../widget/SmallWidget.tsx");
assert.ok(small.includes("measureInk(row.statusLabel, layout.statusFont)"));
assert.ok(small.includes("fitStatusInk("));
assert.match(small,
  /\{withNote\(row\.statusLabel, row\.pickupCode\)\}\s*<\/Text>\s*\{senderReference \? \(\s*<WidgetSenderTag\s+reference=\{senderReference\}\s+colors=\{widgetStatusWordTagStyle\(row\.semantic, row\.statusLabel\)\}\s*\/>\s*\) : null\}\s*<\/HStack>/,
  "the tag directly follows the status word in its colours");
assert.match(small, /<HStack alignment="center" spacing=\{4\}/, "4 points after the status word");
assert.doesNotMatch(small, /" · 寄"/, "the 2×2 does not use the plain-text mark");
assert.doesNotMatch(small, /SenderBadge/);
assert.doesNotMatch(small, /widgetIdentityText/);

// The 4×2 status and outgoing mark share their vertical metrics, with independent horizontal insets.
const medium = source("../widget/MediumWidget.tsx");
assert.ok(medium.includes("const IDENTITY_FONT = 15;"));
assert.ok(medium.includes("measureInk(widgetIdentityText(props.row), IDENTITY_FONT)"));
const header = medium.match(
  /<HStack spacing=\{6\}>\s*<Text font=\{IDENTITY_FONT\} fontWeight="semibold" monospacedDigit lineLimit=\{1\}>\s*\{widgetIdentityText\(props\.row\)\}\s*<\/Text>\s*<HStack spacing=\{4\}>\s*<ExpressCapsule reference=\{reference\} colors=\{statusStyle\} status=\{props\.row\.statusLabel\} horizontal=\{5\} \/>\s*\{props\.row\.sender === true \? \(\s*<WidgetSenderTag reference=\{reference\} colors=\{statusStyle\} \/>\s*\) : null\}\s*<\/HStack>\s*<\/HStack>\s*\{note \? \(\s*(<Text[\s\S]*?<\/Text>)\s*\) : null\}\s*<Spacer \/>\s*<\/HStack>/,
);
assert.ok(header, "identity → status capsule → 寄 tag → note");
const [, noteText] = header;
assert.match(noteText, /font=\{15\}/, "the note at the identity's size");
assert.match(noteText, /fontWeight="semibold"/);
assert.match(noteText, /foregroundStyle=\{statusStyle\.foreground\}/, "the note in the capsule's text colour");
assert.match(noteText, /lineLimit=\{1\}/);
assert.match(noteText, /layoutPriority=\{-1\}/, "the note gives way first");
assert.match(noteText, /\{`\$\{NOTE_SEPARATOR\}\$\{note\}`\}/);
assert.ok(medium.includes("const note = shipmentStatusNote(props.row.note, props.row.pickupCode);"));
// The capsule and the identity have no priority of their own: they keep sharing the width as before.
assert.doesNotMatch(header[0].split("{note ?")[0], /layoutPriority/);
assert.doesNotMatch(medium, /withNote/);
assert.doesNotMatch(medium, /· 寄/, "the 4×2 does not use the plain-text mark");
assert.doesNotMatch(medium, /SenderBadge/);

// App list (「备注放在 寄 后面」): an outgoing row reads 状态 [寄] · 备注; incoming parcels may show a pickup code before the note.
const row = source("../components/ShipmentRow.tsx");
const listHeader = row.match(
  /<HStack alignment="center" spacing=\{0\}>\s*<HStack alignment="center" spacing=\{6\}>\s*(<Text[\s\S]*?<\/Text>)\s*\{sender \? \(\s*<SenderBadge semantic=\{presentationStatus\.semantic\} label=\{presentationStatus\.text\} \/>\s*\) : null\}\s*<\/HStack>\s*\{senderNote \? \(\s*(<Text[\s\S]*?<\/Text>)\s*\) : null\}\s*<\/HStack>/,
);
assert.ok(listHeader, "status → 寄 → note in the app list");
const [, listStatus, listNote] = listHeader;
assert.match(listStatus, /\{formatCjkSpacing\(sender \? presentationStatus\.text : shipmentRowLabel\(presentationStatus\.text, item\)\)\}/);
assert.match(listNote, /\{formatCjkSpacing\(`\$\{NOTE_SEPARATOR\}\$\{senderNote\}`\)\}/);
assert.match(listNote, /layoutPriority=\{-1\}/);
for (const attribute of ['font="body"', 'fontWeight="semibold"', "lineLimit={1}",
  "foregroundStyle={statusTextTint(presentationStatus.semantic, { label: presentationStatus.text })}"]) {
  assert.ok(listStatus.includes(attribute) && listNote.includes(attribute), `status and note share ${attribute}`);
}
assert.match(row, /const sender = item\.identity\.sender === true;/);
assert.match(row, /const senderNote = sender \? String\(item\.note \|\| ""\)\.trim\(\) : "";/);
const badge = source("../components/SenderBadge.tsx");
assert.ok(badge.includes('measureInk(formatCjkSpacing(props.displayed ?? props.label), "body")'));
assert.ok(source("../pages/DetailPage.tsx").includes("displayed={statusText}"));
console.log("Widget sender mark passed");

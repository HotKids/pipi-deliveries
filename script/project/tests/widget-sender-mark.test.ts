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

// Shared tag across both sizes. Owner 2026-12-08 (「保持跟状态词一模一样的框跟圆角  然后寄的圆角始终保留
// 即使状态词没外框」「颜色也跟随」「那就按照 11-27 定的」): the call site passes the status colours, the
// tag keeps the capsule's 3-point continuous corners at the 2026-11-27 size, never compressed.
const tagSource = source("../widget/WidgetSenderTag.tsx");
const tag = tagSource.match(/export function WidgetSenderTag\(props: \{[\s\S]*?\}\) \{\s*return \(\s*(<Text[\s\S]*?<\/Text>)\s*\);\s*\}/);
assert.ok(tag, "the shared tag always returns its Text");
assert.match(tag[1], /font=\{props\.font\}/);
assert.match(tag[1], /foregroundStyle=\{props\.colors\.foreground\}/);
assert.match(tag[1], /padding=\{\{ horizontal: 3\.5, vertical: props\.verticalPadding \}\}/);
assert.match(tag[1], /background=\{props\.colors\.background\}/);
assert.match(tag[1], /cornerRadius: 3,\s*style: "continuous"/);
assert.match(tag[1], /lineLimit=\{1\}/);
assert.match(tag[1], /fixedSize=\{\{ horizontal: true, vertical: true \}\}/);
assert.match(tag[1], /layoutPriority=\{1\}/);
assert.match(tag[1], />\s*寄\s*<\/Text>/);
assert.doesNotMatch(tagSource, /117, 117, 117|#616161|#BDBDBD/i, "the neutral gray tag is gone");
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

// 2×2: the tag follows the status word one point under the carrier line, in the word's colours; the
// identity line stays plain.
const small = source("../widget/SmallWidget.tsx");
assert.match(small,
  /\{row\.statusLabel\}\s*<\/Text>\s*\{row\.sender === true \? \(\s*<WidgetSenderTag\s+font=\{layout\.companyFont - 1\}\s+verticalPadding=\{1\}\s+colors=\{widgetStatusWordTagStyle\(row\.semantic, row\.statusLabel\)\}\s*\/>\s*\) : null\}\s*<\/HStack>/,
  "the tag directly follows the status word in its colours");
assert.match(small, /<HStack alignment="center" spacing=\{4\}/, "4 points after the status word");
assert.doesNotMatch(small, /" · 寄"/, "the 2×2 does not use the plain-text mark");
assert.doesNotMatch(small, /SenderBadge/);
assert.doesNotMatch(small, /widgetIdentityText/);

// 4×2 (「差不多样式就是 4*2 小组件前后对调」「备注放在 寄 后面」「全都改」): identity, then the status capsule,
// then the tag 4 points after it in the capsule's own style at 10pt / 1.5pt (one notch under the 11pt / 2pt
// capsule), then the note outside the capsule as status-coloured text that gives way first.
const medium = source("../widget/MediumWidget.tsx");
const header = medium.match(
  /<HStack spacing=\{0\} frame=\{\{ maxWidth: "infinity" \}\}>[\s\S]*?<HStack spacing=\{6\}>\s*<Text font=\{15\} fontWeight="semibold" monospacedDigit lineLimit=\{1\}>\s*\{widgetIdentityText\(props\.row\)\}\s*<\/Text>\s*<HStack spacing=\{4\}>\s*(<Text[\s\S]*?<\/Text>)\s*\{props\.row\.sender === true \? \(\s*<WidgetSenderTag font=\{(\d+)\} verticalPadding=\{([0-9.]+)\} colors=\{statusStyle\} \/>\s*\) : null\}\s*<\/HStack>\s*<\/HStack>\s*\{note \? \(\s*(<Text[\s\S]*?<\/Text>)\s*\) : null\}\s*<Spacer \/>\s*<\/HStack>/,
);
assert.ok(header, "identity → status capsule → 寄 tag → note");
const [, capsule, tagFont, tagVerticalPadding, noteText] = header;
assert.match(capsule, />\s*\{props\.row\.statusLabel\}\s*<\/Text>$/, "the capsule shows the status alone");
assert.doesNotMatch(capsule, /note|withNote/, "the note left the capsule");
assert.equal(capsule.match(/font=\{(\d+)\}/)?.[1], "11");
assert.match(capsule, /foregroundStyle=\{statusStyle\.foreground\}/);
assert.match(capsule, /background=\{statusStyle\.background\}/);
assert.match(capsule, /cornerRadius: 3,/);
assert.equal(tagFont, "10", "the tag keeps the 2026-11-27 size, one point under the capsule");
assert.equal(tagVerticalPadding, "1.5");
assert.match(noteText, /font=\{15\}/, "the note at the identity's size");
assert.match(noteText, /fontWeight="semibold"/);
assert.match(noteText, /foregroundStyle=\{statusStyle\.foreground\}/, "the note in the capsule's text colour");
assert.match(noteText, /lineLimit=\{1\}/);
assert.match(noteText, /layoutPriority=\{-1\}/, "the note gives way first");
assert.match(noteText, /\{`\$\{NOTE_SEPARATOR\}\$\{note\}`\}/);
assert.match(medium, /const note = String\(props\.row\.note \|\| ""\)\.trim\(\);/);
// The capsule and the identity have no priority of their own: they keep sharing the width as before.
assert.doesNotMatch(capsule, /layoutPriority/, "the status capsule keeps its earlier sizing on every row");
assert.doesNotMatch(medium, /withNote/);
assert.doesNotMatch(medium, /· 寄/, "the 4×2 does not use the plain-text mark");
assert.doesNotMatch(medium, /SenderBadge/);

// App list (「备注放在 寄 后面」): an outgoing row reads 状态 [寄] · 备注; any other row keeps 状态 · 备注.
const row = source("../components/ShipmentRow.tsx");
const listHeader = row.match(
  /<HStack alignment="center" spacing=\{0\}>\s*<HStack alignment="center" spacing=\{6\}>\s*(<Text[\s\S]*?<\/Text>)\s*\{sender \? \(\s*<SenderBadge semantic=\{presentationStatus\.semantic\} label=\{presentationStatus\.text\} \/>\s*\) : null\}\s*<\/HStack>\s*\{senderNote \? \(\s*(<Text[\s\S]*?<\/Text>)\s*\) : null\}\s*<\/HStack>/,
);
assert.ok(listHeader, "status → 寄 → note in the app list");
const [, listStatus, listNote] = listHeader;
assert.match(listStatus, /\{formatCjkSpacing\(sender \? presentationStatus\.text : withShipmentNote\(presentationStatus\.text, item\)\)\}/);
assert.match(listNote, /\{formatCjkSpacing\(`\$\{NOTE_SEPARATOR\}\$\{senderNote\}`\)\}/);
assert.match(listNote, /layoutPriority=\{-1\}/);
for (const attribute of ['font="body"', 'fontWeight="semibold"', "lineLimit={1}",
  "foregroundStyle={statusTextTint(presentationStatus.semantic, { label: presentationStatus.text })}"]) {
  assert.ok(listStatus.includes(attribute) && listNote.includes(attribute), `status and note share ${attribute}`);
}
assert.match(row, /const sender = item\.identity\.sender === true;/);
assert.match(row, /const senderNote = sender \? String\(item\.note \|\| ""\)\.trim\(\) : "";/);
console.log("Widget sender mark passed");

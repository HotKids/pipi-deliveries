import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { NOW } from "./state-storage-mock.ts";
import { platformShipment } from "./platform-refresh-fixture.ts";
import type { Shipment } from "../models.ts";
import { formatCjkSpacing } from "../services/cjk-spacing.ts";
import { EXPRESS_TOAST_COPY } from "../services/express-toast-copy.ts";
import { jdSignCodeVisible } from "../services/jd-express-enhancement.ts";
import { PddDetailCapture, pddParcelDetails } from "../services/pdd-parcel-details.ts";
import { clearPlatformLogin, platformSession, savePlatformLogin } from "../services/platform-accounts.ts";
import { samePlatformTarget } from "../services/platform-parcel-merge.ts";
import { emptyState, loadState, savePlatformParcelData, saveState } from "../services/storage.ts";
import { iconTileShape } from "../components/icon-tile.ts";
import { shipmentNotificationEvent } from "../services/notification-events.ts";
import { saveNotificationStatuses } from "../services/notification-preferences.ts";
import {
  PARCEL_LOCK_SCREEN_BOX,
  PICKUP_CARD_FOREGROUND,
  parcelCardArtwork,
  pickupCardAppearance,
  pickupCardPalette,
} from "../services/parcel-card-appearance.ts";
import {
  PARCEL_ACTIVITY_PREVIEW,
  parcelActivityContent,
  parcelPickupSubtitle,
} from "../services/parcel-pickup.ts";
import {
  withNote,
  statusBadgeFillTint,
  statusCapsuleAccent,
  statusTextAccent,
  statusTextTint,
} from "../services/status.ts";
import { MEAL_ARTWORK_TOKENS } from "../components/pickup-card-tokens.generated.ts";

type VNode = { type: string; props: Record<string, unknown>; children: unknown[] };

function findMatchingBrace(source: string, openBraceIndex: number): number {
  let depth = 0;
  let i = openBraceIndex;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch;
      i += 1;
      while (i < source.length) {
        if (source[i] === "\\") {
          i += 2;
          continue;
        }
        if (q === "`" && source[i] === "$" && source[i + 1] === "{") {
          i = findMatchingBrace(source, i + 1) + 1;
          continue;
        }
        if (source[i] === q) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      const nl = source.indexOf("\n", i + 2);
      i = nl === -1 ? source.length : nl + 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end === -1 ? source.length : end + 2;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  throw new Error(`Unclosed brace at ${openBraceIndex}`);
}

function lowerTsxJsx(source: string): string {
  const parseElement = (start: number): { code: string; end: number } | null => {
    if (source.startsWith("<>", start)) {
      const children = parseChildren(start + 2, "");
      return { code: `__h("Fragment", {}, ${children.items.join(", ")})`, end: children.end };
    }
    const tagMatch = /^<([A-Z][A-Za-z0-9]*)\b/.exec(source.slice(start));
    if (!tagMatch) return null;
    const tagName = tagMatch[1]!;
    let i = start + tagMatch[0].length;
    const propParts: string[] = [];
    let currentObjEntries: string[] = [];
    const flushObj = () => {
      if (currentObjEntries.length > 0) {
        propParts.push(`{ ${currentObjEntries.join(", ")} }`);
        currentObjEntries = [];
      }
    };
    while (i < source.length) {
      while (i < source.length && /\s/.test(source[i]!)) i += 1;
      if (source.startsWith("/>", i)) {
        flushObj();
        const propsExpr = propParts.length === 0 ? "{}" : propParts.length === 1 ? propParts[0]! : `Object.assign({}, ${propParts.join(", ")})`;
        return { code: `__h(${tagName}, ${propsExpr})`, end: i + 2 };
      }
      if (source[i] === ">") {
        flushObj();
        const propsExpr = propParts.length === 0 ? "{}" : propParts.length === 1 ? propParts[0]! : `Object.assign({}, ${propParts.join(", ")})`;
        const children = parseChildren(i + 1, tagName);
        const childSuffix = children.items.length > 0 ? `, ${children.items.join(", ")}` : "";
        return { code: `__h(${tagName}, ${propsExpr}${childSuffix})`, end: children.end };
      }
      if (source.startsWith("{...", i)) {
        flushObj();
        const close = findMatchingBrace(source, i);
        propParts.push(lowerTsxJsx(source.slice(i + 4, close)));
        i = close + 1;
        continue;
      }
      const attrMatch = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(source.slice(i));
      if (!attrMatch) throw new Error(`Unexpected JSX attribute near: ${source.slice(i, i + 40)}`);
      const attrName = attrMatch[1]!;
      i += attrName.length;
      if (source[i] === "=") {
        i += 1;
        if (source[i] === "{") {
          const close = findMatchingBrace(source, i);
          currentObjEntries.push(`${attrName}: (${lowerTsxJsx(source.slice(i + 1, close))})`);
          i = close + 1;
        } else if (source[i] === '"' || source[i] === "'") {
          const q = source[i]!;
          let endQ = i + 1;
          while (endQ < source.length && source[endQ] !== q) {
            if (source[endQ] === "\\") endQ += 2;
            else endQ += 1;
          }
          currentObjEntries.push(`${attrName}: ${source.slice(i, endQ + 1)}`);
          i = endQ + 1;
        } else {
          throw new Error(`Unsupported JSX attribute value near: ${source.slice(i, i + 30)}`);
        }
      } else {
        currentObjEntries.push(`${attrName}: true`);
      }
    }
    throw new Error(`Unclosed JSX opening tag <${tagName}`);
  };

  const parseChildren = (start: number, expectedTag: string): { items: string[]; end: number } => {
    const closeToken = expectedTag ? `</${expectedTag}>` : "</>";
    const items: string[] = [];
    let i = start;
    let textStart = start;
    const flushText = (endIdx: number) => {
      const raw = source.slice(textStart, endIdx);
      const trimmed = raw.replace(/^\s*\n\s*/g, "").replace(/\s*\n\s*$/g, "");
      if (trimmed) items.push(JSON.stringify(trimmed));
    };
    while (i < source.length) {
      if (source.startsWith(closeToken, i)) {
        flushText(i);
        return { items, end: i + closeToken.length };
      }
      if (source[i] === "{") {
        flushText(i);
        const close = findMatchingBrace(source, i);
        const inner = source.slice(i + 1, close).trim();
        if (inner && !/^\/\*[\s\S]*\*\/$/.test(inner)) {
          items.push(`(${lowerTsxJsx(inner)})`);
        }
        i = close + 1;
        textStart = i;
        continue;
      }
      if (source[i] === "<" && (source.startsWith("<>", i) || /^<[A-Z]/.test(source.slice(i)))) {
        flushText(i);
        const childEl = parseElement(i);
        if (!childEl) throw new Error(`Failed to parse child JSX at ${source.slice(i, i + 30)}`);
        items.push(childEl.code);
        i = childEl.end;
        textStart = i;
        continue;
      }
      i += 1;
    }
    throw new Error(`Missing closing tag ${closeToken}`);
  };

  let out = "";
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch;
      let j = i + 1;
      while (j < source.length) {
        if (source[j] === "\\") {
          j += 2;
          continue;
        }
        if (q === "`" && source[j] === "$" && source[j + 1] === "{") {
          const close = findMatchingBrace(source, j + 1);
          out += source.slice(i, j + 2) + lowerTsxJsx(source.slice(j + 2, close)) + "}";
          i = close + 1;
          j = i;
          continue;
        }
        if (source[j] === q) {
          j += 1;
          break;
        }
        j += 1;
      }
      out += source.slice(i, j);
      i = j;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      const nl = source.indexOf("\n", i + 2);
      const end = nl === -1 ? source.length : nl + 1;
      out += source.slice(i, end);
      i = end;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const endComment = source.indexOf("*/", i + 2);
      const end = endComment === -1 ? source.length : endComment + 2;
      out += source.slice(i, end);
      i = end;
      continue;
    }
    const prev = i > 0 ? source[i - 1]! : "";
    if (ch === "<" && !/[A-Za-z0-9_$]/.test(prev) && (source.startsWith("<>", i) || /^<[A-Z][A-Za-z0-9]*\b/.test(source.slice(i)))) {
      const el = parseElement(i);
      if (el) {
        out += el.code;
        i = el.end;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

const h = (type: string, props: Record<string, unknown>, ...children: unknown[]): VNode => ({
  type,
  props: props ?? {},
  children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
});

test("2026-12-04 §E: DetailPage pickup code box aligns metrics, uses Dynamic Type, emphasizes code, renders house.fill, wraps long location, and preserves tap copy", async () => {
  const detailSource = readFileSync(new URL("../pages/DetailPage.tsx", import.meta.url), "utf8");

  // Extract product-name box and pickup-code box for side-by-side container metric parity
  const productBoxMatch = /\{showParcelInfo \? \(\s*<Section>\s*([\s\S]*?)\s*<\/Section>\s*\) : null\}/.exec(detailSource);
  assert.ok(productBoxMatch, "located DetailPage product-name Section");
  assert.match(productBoxMatch[1]!, /spacing=\{4\}\s+padding=\{\{ vertical: 8 \}\}/);

  const pickupStart = detailSource.indexOf("{pickup || signCode ? (");
  assert.ok(pickupStart > 0, "located DetailPage pickup Section");
  const pickupBraceEnd = findMatchingBrace(detailSource, pickupStart);
  const pickupJsxExpr = detailSource.slice(pickupStart + 1, pickupBraceEnd);

  // Verify no hardcoded 15 or 13 font sizes and no copy icon inside the pickup box
  assert.doesNotMatch(pickupJsxExpr, /font=\{(?:15|13)\}/, "pickup box must use Dynamic Type text styles instead of hardcoded 15/13");
  assert.doesNotMatch(pickupJsxExpr, /doc\.on\.doc/, "pickup box must not add a copy icon on the right");

  const compiledPickupExpr = stripTypeScriptTypes(
    lowerTsxJsx(`function __evalPickupSection() { return (${pickupJsxExpr}); }`),
  ) + "\nreturn __evalPickupSection();";
  let copiedPayloads: string[] = [];
  let copyOutcome: "copied" | "failed" = "copied";
  let notices: string[] = [];

  const renderPickupSection = Function(
    "__h",
    "Section",
    "VStack",
    "HStack",
    "Text",
    "Image",
    "pickup",
    "copyText",
    "setNotice",
    "EXPRESS_TOAST_COPY",
    "formatCjkSpacing",
    "signCode",
    compiledPickupExpr,
  ) as (
    hFn: typeof h,
    SectionTag: string,
    VStackTag: string,
    HStackTag: string,
    TextTag: string,
    ImageTag: string,
    pickupArg: ReturnType<typeof parcelActivityContent>,
    copyFn: (value: string) => Promise<"copied" | "failed">,
    noticeFn: (msg: string) => void,
    toastCopy: typeof EXPRESS_TOAST_COPY,
    cjkSpacing: typeof formatCjkSpacing,
    signCode?: string,
  ) => VNode | null;

  const baseShipment: Shipment = {
    identity: {
      id: "synth-detail-pickup",
      bindingSource: null,
      sourceOwner: "synthetic",
      sourceId: "SYNTH00001234",
      phoneTail: "",
      courierCode: "yto",
      companyName: "圆通速递",
      manuallyAdded: false,
      createdAtMs: 1,
    },
    timeline: {
      provider: "synthetic",
      waybill: "SYNTH00001234",
      courierCode: "yto",
      companyName: "圆通速递",
      semantic: "WAITING_PICKUP",
      statusEventAtMs: 2,
      latestTimeText: "",
      latestDetail: "",
      tracks: [],
      successAtMs: 2,
    },
    updatedAtMs: 2,
  };

  const longLocation = "示例南山区高新科技园南区示例大道108号智慧生活广场B座一楼菜鸟驿站24号服务台";
  const withLocation = parcelActivityContent({
    ...baseShipment,
    pickup: {
      platform: "cainiao",
      waybill: "SYNTH00001234",
      waybillGeneration: 0,
      capturedAtMs: 2,
      code: "18-3-6042",
      locationName: longLocation,
    },
  });
  assert.ok(withLocation);
  const heading = /\{(formatCjkSpacing\((?:withNote\()?statusText[^}]+)\}/.exec(detailSource)?.[1];
  assert.ok(heading);
  const title = new Function("formatCjkSpacing", "withNote", "statusText", "pickup", "return " + heading);
  assert.equal(title(formatCjkSpacing, withNote, "待上门", withLocation), "待上门 · 18-3-6042");

  const sectionNode = renderPickupSection(
    h,
    "Section",
    "VStack",
    "HStack",
    "Text",
    "Image",
    withLocation,
    async (text) => {
      copiedPayloads.push(text);
      return copyOutcome;
    },
    (msg) => {
      notices.push(msg);
    },
    EXPRESS_TOAST_COPY,
    formatCjkSpacing,
  );
  assert.ok(sectionNode && sectionNode.type === "Section");
  const boxVStack = sectionNode.children[0] as VNode;
  assert.equal(boxVStack.type, "VStack");
  assert.equal(boxVStack.props.alignment, "leading");
  assert.equal(boxVStack.props.spacing, 4, "line spacing matches product-title box (4)");
  assert.deepEqual(boxVStack.props.padding, { vertical: 8 }, "vertical padding matches product-title box (8)");
  assert.deepEqual(boxVStack.props.frame, { maxWidth: "infinity", alignment: "leading" });
  assert.equal(boxVStack.props.contentShape, "rect");
  assert.equal(typeof boxVStack.props.onTapGesture, "function");
  assert.equal(boxVStack.children.length, 2, "renders code row + location row when location is present");

  const codeRow = boxVStack.children[0] as VNode;
  assert.equal(codeRow.type, "HStack");
  assert.equal(codeRow.props.alignment, "firstTextBaseline");
  assert.equal(codeRow.children.length, 2, "only prefix label and code text (no copy icon)");

  const prefixLabel = codeRow.children[0] as VNode;
  assert.equal(prefixLabel.type, "Text");
  assert.equal(prefixLabel.props.font, "subheadline");
  assert.equal(prefixLabel.props.fontWeight, "regular");
  assert.equal(prefixLabel.props.foregroundStyle, "secondaryLabel");
  assert.deepEqual(prefixLabel.children, ["取件码"]);

  const codeValue = codeRow.children[1] as VNode;
  assert.equal(codeValue.type, "Text");
  assert.equal(codeValue.props.font, "body", "code uses Dynamic Type body (one step larger than subheadline)");
  assert.equal(codeValue.props.fontWeight, "semibold");
  assert.equal(codeValue.props.monospacedDigit, true);
  assert.equal(codeValue.props.foregroundStyle, "label", "code uses default primary text color, never carrier brand color");
  assert.equal(codeValue.props.lineLimit, undefined, "code wraps without truncation at accessibility Dynamic Type sizes");
  assert.deepEqual(codeValue.children, ["18-3-6042"]);

  const locationRow = boxVStack.children[1] as VNode;
  assert.equal(locationRow.type, "HStack");
  assert.equal(locationRow.props.alignment, "firstTextBaseline");
  assert.equal(locationRow.children.length, 2);

  const houseIcon = locationRow.children[0] as VNode;
  assert.equal(houseIcon.type, "Image");
  assert.equal(houseIcon.props.systemName, "house.fill");
  assert.equal(houseIcon.props.font, "footnote");
  assert.equal(houseIcon.props.foregroundStyle, "secondaryLabel");

  const locationText = locationRow.children[1] as VNode;
  assert.equal(locationText.type, "Text");
  assert.equal(locationText.props.font, "footnote");
  assert.equal(locationText.props.foregroundStyle, "secondaryLabel");
  assert.equal(locationText.props.lineLimit, undefined, "long location wraps cleanly without truncation");
  assert.deepEqual(locationText.props.fixedSize, { horizontal: false, vertical: true });
  assert.deepEqual(locationText.children, [formatCjkSpacing(longLocation)]);

  // Whole-box tap copies code and triggers existing toast feedback
  (boxVStack.props.onTapGesture as () => void)();
  await Promise.resolve();
  assert.deepEqual(copiedPayloads, ["18-3-6042"]);
  assert.deepEqual(notices, [EXPRESS_TOAST_COPY.pickupCodeCopied]);

  copyOutcome = "failed";
  (boxVStack.props.onTapGesture as () => void)();
  await Promise.resolve();
  assert.deepEqual(notices, [EXPRESS_TOAST_COPY.pickupCodeCopied, EXPRESS_TOAST_COPY.copyFailed]);

  // Omission of location row when location is blank
  const withoutLocation = parcelActivityContent({
    ...baseShipment,
    pickup: {
      platform: "cainiao",
      waybill: "SYNTH00001234",
      waybillGeneration: 0,
      capturedAtMs: 2,
      code: "18-3-6042",
      locationName: "",
    },
  });
  assert.ok(withoutLocation);
  assert.equal(withoutLocation.location, "");
  const codeOnlySection = renderPickupSection(
    h, "Section", "VStack", "HStack", "Text", "Image",
    withoutLocation, async () => "copied", () => {}, EXPRESS_TOAST_COPY, formatCjkSpacing,
  );
  assert.ok(codeOnlySection);
  const codeOnlyVStack = codeOnlySection.children[0] as VNode;
  assert.equal(codeOnlyVStack.children.length, 1, "when location is empty, only the code row is rendered");
  const signOnly = renderPickupSection(
    h, "Section", "VStack", "HStack", "Text", "Image",
    undefined, async text => { copiedPayloads.push(text); return "copied"; },
    () => {}, EXPRESS_TOAST_COPY, formatCjkSpacing, "4821",
  );
  assert.equal(signOnly?.type, "Section");
  const signBox = signOnly!.children[0] as VNode;
  assert.equal(signBox.children.length, 1);
  (signBox.props.onTapGesture as () => void)();
  assert.equal(copiedPayloads.at(-1), "4821", "a lone JD code occupies the pickup slot and copies its own value");
});

test("PDD parcel details keep signing and split logistics actions independent", async t => {
  t.mock.method(Date, "now", () => NOW);
  const page = readFileSync(new URL("../pages/DetailPage.tsx", import.meta.url), "utf8");
  const fields = page.slice(page.indexOf("  const pddDetails ="), page.indexOf("  const jdSignPhoto ="));
  const pickup = page.indexOf("{pickup || signCode ? (");
  const timeline = page.indexOf("<Section\n        header=", pickup);
  assert.ok(fields && pickup > 0 && timeline > pickup);
  const nodes = ["Section", "VStack", "HStack", "Text", "Image", "Button"];
  const source = `function render() {
    const useMemo = fn => fn(), detailPostPaintReady = true, pddAccount = 0;
    ${fields}
    const content = <>${page.slice(pickup, timeline)}</>;
    return { ...content, signImage };
  }`;
  const render = Function("__h", ...nodes, "pddParcelDetails", "jdSignCodeVisible", "shipment", "jdCurrent",
    "pickup", "copyText", "setNotice", "EXPRESS_TOAST_COPY", "openExternalApp",
    "openingExternalApp", "iconTileShape", "formatCjkSpacing", stripTypeScriptTypes(lowerTsxJsx(source)) + "\nreturn render();");
  const actions: unknown[] = [];
  const action = (value: unknown) => { actions.push(value); };
  const show = (shipment: Shipment, jdCode = "", pickup = false): VNode & { signImage?: string } =>
    render(h, ...nodes, pddParcelDetails, jdSignCodeVisible, shipment, { signCode: jdCode },
      pickup ? { code: "pick" } : undefined, async (code: string) => { action(code); return "copied"; },
      () => {}, EXPRESS_TOAST_COPY, action, false, iconTileShape, formatCjkSpacing);
  const descendants = (node: VNode): VNode[] => [node, ...node.children.filter((item): item is VNode =>
    !!item && typeof item === "object").flatMap(descendants)];
  const text = (node: VNode) => descendants(node).filter(item => item.type === "Text").flatMap(item => item.children);
  const photo = "https://img.pddpic.com/synthetic-sign.png";
  const sibling = { carrierName: "测试快递", waybill: "SYNTH00001234", status: "运输中", estimate: "预计明天送达",
    summary: "包裹已发出", imageUrl: "https://img.pddpic.com/synthetic-part.png" };
  savePlatformLogin("pinduoduo", "", { kind: "web", cookies: [{ name: "synthetic", value: "local",
    domain: ".yangkeduo.com", path: "/", isSecure: true, isHTTPOnly: true, isSessionOnly: true }] }, "synthetic-owner");
  const session = platformSession("pinduoduo")!;
  const waybill = "SYNTH00001235", orderId = "260908-0000123456789", shippingId = "21";
  const base = platformShipment(NOW, "pinduoduo", waybill);
  const initial = { ...base, identity: { ...base.identity, manuallyAdded: true },
    pddImport: { ownerKey: session.ownerKey, orderId, shippingId } };
  saveState({ ...emptyState(), shipments: [initial] }, NOW);
  const observed = loadState();
  const target = observed.shipments[0]!;
  t.mock.method(globalThis, "fetch", async () => Response.json({ result: { list: [
    { shipping_name: sibling.carrierName, tracking_number: sibling.waybill, status_type_desc: sibling.status,
      time_forecast_desc: sibling.estimate, track_desc: sibling.summary, pic_url: sibling.imageUrl },
    { tracking_number: waybill, shipping_id: shippingId },
  ] } }));
  const capture = new PddDetailCapture(orderId, waybill, shippingId);
  capture.accept({ signCode: "0012", signImageUrl: photo,
    packageInfoJumpUrl: "https://mobile.yangkeduo.com/psnl_goods_help.html?order_sn=" + orderId });
  const pddDetails = await capture.finish(target, session, () => true);
  savePlatformParcelData({ observed, owner: session.ownerKey, current: () => true, detailTarget: target,
    parcels: [{ source: "pinduoduo", waybill, orderIds: [orderId], shippingId, pddDetails }] }, NOW + 10);
  const { shipments } = loadState();
  assert.equal(shipments.length, 1, "split package previews never create shipments");
  const persisted = shipments[0]!;
  const details = persisted.pddImport!.details!;
  assert.equal(details?.parts?.length, 2);
  const tree = show(persisted, "4821", true);
  const entries = descendants(tree);
  assert.deepEqual(text(tree), ["取件码", "pick", "签收码", "0012",
    "测试快递 SYNTH00001234", "运输中 · 预计明天送达", "包裹已发出", "快递 SYNTH00001235"]);
  assert.ok(entries.some(item => item.props.title === "同单包裹"));
  assert.ok(entries.some(item => item.props.imageUrl === sibling.imageUrl));
  const sign = entries.find(item => item.type === "HStack" && text(item).includes("签收码"))!;
  (sign.props.onTapGesture as () => void)();
  for (const button of entries.filter(item => item.type === "Button")) (button.props.action as () => void)();
  assert.deepEqual(actions, ["0012", ...details.parts!]);
  assert.deepEqual(text(show(initial, "4821")), ["签收码", "4821"]);
  const partial = (fields: object) => show({ ...persisted, pddImport: { ...persisted.pddImport!,
    details: { association: details.association, ...fields } } });
  const imageOnly = partial({ signImageUrl: photo });
  assert.equal(imageOnly.signImage, photo);
  assert.equal(imageOnly.children.length, 0, "a signing picture uses the same thumbnail, never a second details card");
  const previewEffect = page.slice(page.indexOf("  const signScope ="), page.indexOf("  useEffect(() => {\n    if (!jdScope"));
  const inspect = page.slice(page.indexOf("  const inspectDetailPhoto ="), page.indexOf("  useEffect(", page.indexOf("  const inspectDetailPhoto =")));
  const sourceProps = page.slice(page.indexOf("signPhoto={"), page.indexOf("interactiveToggle={true}"));
  const mount = Function("__h", "DetailPhoto", "Navigation", "readOwnerState", "shipment", "samePlatformTarget",
    "pddParcelDetails", "loadSignCodeImage", "signImage", "useState", "useEffect",
    stripTypeScriptTypes(lowerTsxJsx(`function render() {
      const jdSignPhoto = null;
      ${previewEffect}
      ${inspect}
      return <DetailPhoto ${sourceProps} onInspectPhoto={inspectDetailPhoto} />;
    }`)) + "\nreturn render();");
  const original = { size: "original" }, thumbnail = { size: "thumbnail" }, shown: unknown[] = [];
  let preview: unknown, release: (() => void) | undefined;
  let current = persisted;
  const previewProps = () => mount(h, "DetailPhoto",
    { present: ({ element }: { element: VNode }) => shown.push(element.props.image) },
    () => ({ shipments: [current] }), persisted, samePlatformTarget, pddParcelDetails,
    async (url: string) => { assert.equal(url, photo); return { thumbnail, fullSize: () => original }; },
    pddParcelDetails(current)?.signImageUrl, () => [preview, (next: unknown) => { preview = next; }],
    (effect: () => (() => void) | undefined) => { release = effect(); }).props;
  assert.equal(previewProps().signPhoto, null);
  release!();
  await Promise.resolve();
  assert.ok(!preview);
  previewProps();
  await Promise.resolve();
  const active = previewProps();
  assert.equal(active.signPhoto, thumbnail);
  assert.equal(active.signCodeImage, true);
  active.onInspectPhoto("sign", thumbnail);
  current = { ...persisted, forcedCompletedAtMs: NOW };
  active.onInspectPhoto("sign", thumbnail);
  assert.deepEqual(shown, [original], "completion invalidates even a previously captured long press");
  assert.equal(previewProps().signPhoto, null);
  assert.equal(preview, null, "the sign image is released after completion");
  for (const closed of [show({ ...persisted, timeline: { ...persisted.timeline, semantic: "COMPLETED" } }),
    show({ ...persisted, timeline: { ...persisted.timeline, semantic: "CANCELLED" } }),
    show({ ...persisted, forcedCompletedAtMs: NOW })]) {
    assert.ok(!text(closed).includes("0012") && text(closed).includes("测试快递 SYNTH00001234"));
    assert.ok(!closed.signImage);
  }
  assert.equal(show(initial).children.length, 0);
  clearPlatformLogin("pinduoduo", session.generation);
  assert.equal(show(persisted).children.length, 0);
});

test("2026-12-04 §C (lines 242 & 248): iOS unknown subtype label falls back by DELIVERY semantic to orange, and notification comparison ignores label rename", () => {
  // Line 242: If an older iOS build's tone table does not contain an unknown subtype label,
  // statusTextAccent & statusCapsuleAccent fall back via statusLabel("DELIVERY") ("派送中") to orange.
  assert.equal(statusTextAccent("DELIVERY", "未知待上门子类词", false), statusTextAccent("DELIVERY", "派送中", false));
  assert.equal(statusTextAccent("DELIVERY", "未知待上门子类词", true), statusTextAccent("DELIVERY", "派送中", true));
  assert.equal(statusTextAccent("DELIVERY", "未知待上门子类词", false), 0xe65100);
  assert.equal(statusTextAccent("DELIVERY", "未知待上门子类词", true), 0xf49335);
  assert.equal(statusCapsuleAccent("DELIVERY", "未知待上门子类词", false), statusCapsuleAccent("DELIVERY", "派送中", false));
  assert.equal(statusCapsuleAccent("DELIVERY", "未知待上门子类词", true), statusCapsuleAccent("DELIVERY", "派送中", true));
  assert.deepEqual(
    statusTextTint("DELIVERY", { label: "未知待上门子类词" }),
    { light: "#e65100", dark: "#f49335" },
  );
  assert.deepEqual(
    statusBadgeFillTint("DELIVERY", { label: "未知待上门子类词" }),
    statusBadgeFillTint("DELIVERY", { label: "派送中" }),
  );

  // Line 248: Renaming Worker STA_DELIVERING text ("待派送" -> "待上门") on an existing parcel
  // does NOT re-fire iOS parcel notifications because presentedSemantic compares structured semantic ("DELIVERY").
  saveNotificationStatuses(["DELIVERY", "WAITING_PICKUP", "COMPLETED", "DANGER"]);
  const eventAtMs = Date.UTC(2026, 11, 4, 6, 0, 0);
  const makeDelivering = (workerText: string): Shipment => ({
    identity: {
      id: "interface5:auto:SYNTH00005678",
      bindingSource: "interface5",
      sourceOwner: "synthetic-owner",
      sourceId: "SYNTH00005678",
      phoneTail: "5678",
      courierCode: "SF",
      companyName: "顺丰速运",
      manuallyAdded: false,
      createdAtMs: eventAtMs - 60_000,
    },
    timeline: {
      provider: "interface5",
      waybill: "SYNTH00005678",
      courierCode: "SF",
      companyName: "顺丰速运",
      semantic: "DELIVERY",
      structuredStatus: true,
      statusEventAtMs: eventAtMs,
      normalizedStatus: {
        version: 1,
        scope: "SHIPMENT",
        semantic: "DELIVERY",
        code: "STA_DELIVERING",
        text: workerText,
        priority: 1,
        eventAtMs,
        structured: true,
      },
      latestTimeText: "2026-12-04 14:00:00",
      latestDetail: "快件已到达驿站，准备送货上门",
      tracks: [{
        timeText: "2026-12-04 14:00:00",
        timeMs: eventAtMs,
        detail: "快件已到达驿站，准备送货上门",
        statusCode: "STA_DELIVERING",
        raw: {},
      }],
      successAtMs: eventAtMs,
    },
    updatedAtMs: eventAtMs,
  });

  const previousLegacy = makeDelivering("驿站派送中");
  const previousOldWord = makeDelivering("待派送");
  const currentNewWord = makeDelivering("待上门");
  assert.equal(shipmentNotificationEvent(previousLegacy, currentNewWord), null);
  assert.equal(shipmentNotificationEvent(previousOldWord, currentNewWord), null);
});

test("2026-12-04 §F (lines 379-383): iOS Pickup tab ParcelLiveActivityCard note-title and location buttons wrap intrinsic text/icon width only", () => {
  const cardSource = readFileSync(new URL("../components/ParcelLiveActivityCard.tsx", import.meta.url), "utf8");
  const bodySlice = cardSource.slice(cardSource.indexOf("export const PIPI_CARD = {")).replace(/^export /gm, "");
  const compiledJs = stripTypeScriptTypes(lowerTsxJsx(bodySlice));
  const renderCard = Function(
    "__h",
    "Button",
    "Circle",
    "HStack",
    "Image",
    "Link",
    "Rectangle",
    "Spacer",
    "Text",
    "VStack",
    "ZStack",
    "MEAL_ARTWORK_TOKENS",
    "PARCEL_LOCK_SCREEN_BOX",
    "PICKUP_CARD_FOREGROUND",
    "parcelCardArtwork",
    "pickupCardAppearance",
    "pickupCardPalette",
    "formatCjkSpacing",
    "parcelPickupSubtitle",
    "Script",
    "FileManager",
    "UIImage",
    "gradient",
    `${compiledJs}\nreturn ParcelLiveActivityCard;`,
  )(
    h,
    "Button",
    "Circle",
    "HStack",
    "Image",
    "Link",
    "Rectangle",
    "Spacer",
    "Text",
    "VStack",
    "ZStack",
    MEAL_ARTWORK_TOKENS,
    PARCEL_LOCK_SCREEN_BOX,
    PICKUP_CARD_FOREGROUND,
    parcelCardArtwork,
    pickupCardAppearance,
    pickupCardPalette,
    formatCjkSpacing,
    parcelPickupSubtitle,
    { directory: "/bundle" },
    { isFileSync: () => false },
    { fromFile: () => null },
    (_kind: string, spec: unknown) => spec,
  ) as (props: Record<string, unknown>) => VNode;

  const onEditNote = () => {};
  const onLocationTap = () => {};
  const onDetail = () => {};
  const tree = renderCard({
    data: { ...PARCEL_ACTIVITY_PREVIEW, address: "示例路 8 号" },
    imageRoot: "/art",
    width: 360,
    onEditNote,
    onLocationTap,
    onDetail,
    onCopy: () => {},
    onComplete: () => {},
  });

  // Outer card handles trailing blank-space tap via onTapGesture={onDetail}
  assert.equal(tree.type, "HStack");
  assert.equal(tree.props.onTapGesture, onDetail);

  const findButtonByAction = (node: unknown, targetAction: unknown): VNode | undefined => {
    if (!node || typeof node !== "object") return undefined;
    const vnode = node as VNode;
    if (vnode.type === "Button" && vnode.props.action === targetAction) return vnode;
    for (const child of vnode.children ?? []) {
      const found = findButtonByAction(child, targetAction);
      if (found) return found;
    }
    return undefined;
  };
  const containsSpacer = (node: unknown): boolean => {
    if (!node || typeof node !== "object") return false;
    const vnode = node as VNode;
    if (vnode.type === "Spacer") return true;
    return (vnode.children ?? []).some(containsSpacer);
  };

  const noteBtn = findButtonByAction(tree, onEditNote);
  assert.ok(noteBtn, "located note-title Button on Pickup tab card");
  assert.equal(noteBtn.props.buttonStyle, "plain");
  assert.equal(noteBtn.props.frame, undefined, "note-title Button does not stretch horizontally");
  assert.equal(containsSpacer(noteBtn), false, "note-title Button contains no Spacer");
  const titleText = noteBtn.children[0] as VNode;
  assert.equal(titleText.type, "Text");
  const titleFrame = titleText.props.frame as Record<string, unknown>;
  assert.equal(titleFrame.maxWidth, undefined, "title Text sets height only, keeping intrinsic text width");
  assert.equal(titleFrame.width, undefined);

  const locationBtn = findButtonByAction(tree, onLocationTap);
  assert.ok(locationBtn, "located location Button on Pickup tab card");
  assert.equal(locationBtn.props.buttonStyle, "plain");
  assert.equal(locationBtn.props.frame, undefined, "location Button does not stretch horizontally");
  assert.equal(containsSpacer(locationBtn), false, "location Button contains no Spacer");
  const subtitleHStack = locationBtn.children[0] as VNode;
  assert.equal(subtitleHStack.type, "HStack");
  const subtitleFrame = subtitleHStack.props.frame as Record<string, unknown>;
  assert.equal(subtitleFrame.maxWidth, undefined, "subtitle HStack sets height only, keeping icon + text width");
  assert.equal(subtitleFrame.width, undefined);
});

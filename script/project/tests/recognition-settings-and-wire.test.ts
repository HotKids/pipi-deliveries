import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import * as gateway from "../services/gateway";
import { normalizedRecognitionURL, prepareRecognitionConfig, providerDefaults, recognitionOperation,
  recognitionSettings, saveRecognitionSettings, type RecognitionDraft } from "../services/recognition/settings";
import { parseRecognitionResult, providerRecognitionText, recognitionRequest, recognitionSchema } from "../services/recognition/wire";

const protectedInput = new Map<string, string>();
Object.assign(globalThis, { UUID: { string: randomUUID }, Keychain: {
  get: (name: string) => protectedInput.get(name),
  set: (name: string, value: string) => { protectedInput.set(name, value); return true; },
} });
assert.equal(recognitionSettings().draft.mode, "local");
assert.equal(recognitionOperation(true).config, undefined);
const online: RecognitionDraft = { ...providerDefaults("compatible"), mode: "online", providerName: "Synthetic",
  baseUrl: "https://synthetic.invalid/v1", model: "vision-fixture" };
assert.throws(() => normalizedRecognitionURL("compatible", "https://example:info@synthetic.invalid/v1/"));
assert.throws(() => normalizedRecognitionURL("compatible", "http://synthetic.invalid/v1/"));
assert.throws(() => normalizedRecognitionURL("compatible", "https://synthetic.invalid/v1?x=1"));
assert.throws(() => prepareRecognitionConfig(online, ""));
const fixtureKey = "synthetic-key";
saveRecognitionSettings(online, fixtureKey);
assert.deepEqual(recognitionSettings().draft, online);
assert.equal(recognitionSettings().keyLength, fixtureKey.length);
assert.doesNotMatch(JSON.stringify(recognitionSettings()), /synthetic-key/);
const offline = recognitionOperation(false);
assert.equal(offline.mode, "local", "a missing activation selects local OCR without an online failure notice");
assert.equal(offline.config, undefined);
assert.equal(offline.isCurrent(), true);
assert.deepEqual(recognitionSettings().draft, online);
const prior = recognitionOperation(true);
assert.equal(prior.mode, "online");
assert.equal(prior.config?.model, online.model);
assert.ok(prior.isCurrent());
assert.throws(() => prepareRecognitionConfig({ ...online, baseUrl: "https://different.invalid/v1" }, ""));
assert.throws(() => prepareRecognitionConfig({ ...providerDefaults("gemini"), mode: "online", model: "vision" }, ""));
saveRecognitionSettings({ ...online, mode: "local" }, "");
assert.equal(recognitionOperation(true).mode, "local");
assert.equal(prior.isCurrent(), false);
assert.equal(prepareRecognitionConfig(online, "").baseUrl, online.baseUrl);

const pickup = { brand: "Synthetic", pickupCode: "0123", productName: null, merchantName: null, itemCount: 2, totalAmount: "00.50" };
const result = { pickup, express: null, train: null, flight: null, movie: null };
const extraction = JSON.stringify(result);
const credential = (family: string, fields: object) => parseRecognitionResult(JSON.stringify({
  ...result, pickup: null, takeout: null, taxi: null, [family]: fields,
}));
for (const family of ["takeout", "taxi"]) {
  const pageText = "Example\nExample";
  assert.equal(credential(family, { pageText })?.fields.pageText, pageText);
  for (const fields of [{}, { pageText: "" }, { pageText: "x".repeat(2049) }, { pageText: "x\n".repeat(49) },
    { pageText, action: "cancel" }]) assert.throws(() => credential(family, fields));
  assert.throws(() => parseRecognitionResult(JSON.stringify({ ...result, takeout: null, taxi: null, [family]: { pageText } })));
}
for (const trainNo of ["S4836", "X1", "6063", "v25"]) {
  assert.equal(credential("train", { trainNo, depStation: "甲站", arrStation: "乙站", dateRaw: "12-12", seat: null })?.fields.trainNo, trainNo);
}
for (const trainNo of ["0123", "9001", "D12345"]) {
  assert.throws(() => credential("train", { trainNo, depStation: "甲站", arrStation: "乙站", dateRaw: "12-12", seat: null }));
}
assert.equal(credential("flight", { flightNo: "3U1234", dateRaw: "12-12" })?.fields.flightNo, "3U1234");
assert.throws(() => credential("flight", { flightNo: "PNR123456", dateRaw: "12-12" }));
for (const fields of [{ waybill: null, pickupCode: "0023" },
  { waybill: null, pickupCode: null, parcelCodeText: "丰巢" },
  { waybill: null, pickupCode: "0023", parcelCodeText: "a".repeat(1025) }]) {
  assert.throws(() => credential("express", fields));
}
assert.deepEqual(parseRecognitionResult(extraction), { family: "pickup", fields: pickup });
// I-10 / Popup 3 A2: brandContext is wired in the pickup schema and optional in json_object responses.
const pickupWithContext = { ...pickup, brandContext: "喜茶GO\n订单详情" };
assert.deepEqual(
  parseRecognitionResult(JSON.stringify({ ...result, pickup: pickupWithContext })),
  { family: "pickup", fields: pickupWithContext },
);
assert.equal(parseRecognitionResult(JSON.stringify({ ...result, pickup: null })), null);
for (const invalid of [
  extraction.replace('"pickupCode":', '"pickupCode":null,"pickupCode":'),
  extraction.replace('"0123"', '"12**"'),
  JSON.stringify({ ...result, express: { waybill: "TEST12345678", pickupCode: null } }),
  JSON.stringify({ ...result, pickup: { ...pickup, totalAmount: 0.5 } }),
  JSON.stringify({ ...result, pickup: { ...pickup, brandContext: 123 } }),
  JSON.stringify({ ...result, pickup: { ...pickup, qrPayload: "invented" } }),
]) assert.throws(() => parseRecognitionResult(invalid));

const pickupSchemaArm = (recognitionSchema.properties.pickup as { anyOf: Array<{ properties?: Record<string, unknown>; required?: string[] }> }).anyOf[0]!;
assert.ok(pickupSchemaArm.required?.includes("brandContext"), "I-10: pickup json_schema requests brandContext");
assert.deepEqual(pickupSchemaArm.properties?.brandContext, { type: ["string", "null"] });

const config = prepareRecognitionConfig(online, "");
for (const outputFormat of ["json", "json_schema"] as const) {
  const direct = { ...config, ...providerDefaults("openai"), model: "gpt-6.2-sol", outputFormat };
  const body = JSON.parse(recognitionRequest(direct, "Synthetic", "SYNTHETIC_DATA").body);
  assert.deepEqual(body.reasoning, { effort: "low" });
  assert.equal(body.store, false);
  assert.equal(body.text.format.type, outputFormat === "json" ? "json_object" : "json_schema");
  if (outputFormat === "json_schema") {
    const fields = body.text.format.schema.properties.pickup.anyOf[0].properties;
    const amount = new RegExp(fields.totalAmount.anyOf[0].pattern);
    assert.ok(amount.test("00.50") && amount.test("3"));
    for (const value of ["¥3", "3.141", " ", "-1", "1".repeat(33)]) assert.ok(!amount.test(value));
    assert.equal(fields.itemCount.anyOf[0].minimum, 1);
    assert.equal(fields.itemCount.anyOf[0].maximum, 2147483647);
    assert.ok(amount.test("1".repeat(29) + ".25") && !amount.test("1".repeat(30) + ".25"));
    assert.equal(fields.totalAmount.anyOf[1].type, "null");
    assert.ok(!new RegExp(fields.pickupCode.anyOf[0].pattern).test("  "));
  } else {
    assert.match(body.instructions, /totalAmount is a decimal string.*itemCount is a positive integer/);
  }
  for (const model of ["gpt-6.1-terra", "gpt-6-luna"]) {
    const fast = JSON.parse(recognitionRequest({ ...direct, model }, "Synthetic", "DATA").body);
    assert.equal(fast.model, model);
    assert.match(fast.instructions, /啡快.*pickupCode.*58\.美好如初.*不可填null/u); // cjk-spacing-raw
    assert.match(fast.instructions, /分享口令.*七项全为null.*独立订单.*七项全为null.*无标签.*四位数字/u); // cjk-spacing-raw
    assert.match(fast.instructions, /分行.*独立价格正上方.*规格组首段.*后续商品.*赠品/u);
    assert.match(fast.instructions, /不按常见地名纠错.*青禾东湖餐厅→青禾东湖餐厅.*青禾（东湖店）→东湖店/u);
    assert.match(fast.instructions, /套餐主标题.*子项.*标题内括号/u);
    assert.match(fast.instructions, /取单号.*上方.*已完成/u);
    assert.match(fast.instructions, /Manner.*取餐门店.*Blue Bottle.*无此标签.*JPG Coffee/u);
    assert.match(fast.instructions, /去茶山.*取单号.*椰子.*三号椰/u);
    assert.match(fast.instructions, /只见规格.*productName=null/u); // cjk-spacing-raw
    assert.match(fast.instructions, /品牌已确认.*括号内.*连写.*保留全名/u);
    assert.match(fast.instructions, /咖啡.*GC.*GRID Coffee.*M Stand.*Manner.*取餐门店.*Blue Bottle.*JPG Coffee/u); // cjk-spacing-raw
    assert.match(fast.instructions, /brandContext.*皮粉群/u); // cjk-spacing-raw
    assert.ok(fast.instructions.includes("「场」牌权益或场牌权益"));
    assert.equal(fast.reasoning.effort, "none");
    assert.deepEqual(fast.text.format, body.text.format);
    assert.equal(fast.service_tier, undefined);
  }
  for (const other of [{ ...direct, model: "unknown" }, { ...direct, provider: "compatible" as const }]) {
    assert.equal(JSON.parse(recognitionRequest(other, "Synthetic", "DATA").body).reasoning, undefined);
  }
}
const chat = recognitionRequest(config, "Synthetic prompt", "SYNTHETIC_DATA");
assert.equal(chat.url, online.baseUrl + "/chat/completions");
const chatBody = JSON.parse(chat.body);
assert.equal(chatBody.messages[1].content[0].image_url.url, "data:image/jpeg;base64,SYNTHETIC_DATA");
assert.match(String(chatBody.messages[0].content), /brandContext/, "I-10: instructions request optional brandContext without PII");
assert.deepEqual(chatBody.response_format.json_schema.schema, recognitionSchema);
const responses = JSON.parse(recognitionRequest({ ...config, protocol: "responses" }, "Synthetic prompt", "SYNTHETIC_DATA").body);
assert.equal(responses.store, false);
assert.equal(responses.input[0].content[0].type, "input_image");
const gemini = JSON.parse(recognitionRequest({ ...config, protocol: "gemini" }, "Synthetic prompt", "SYNTHETIC_DATA", false).body);
assert.equal(gemini.contents[0].parts[0].inlineData.mimeType, "image/jpeg");
assert.equal(gemini.generationConfig.thinkingConfig, undefined);
for (const text of [chatBody.messages[0].content, responses.instructions, gemini.systemInstruction.parts[0].text]) {
  assert.match(text, /if the brand cannot be identified independently, copy the complete visible store name/);
  assert.match(text, /before a place name, separator or parenthesized branch/);
  assert.match(text, /Exclude addresses, contact details, promotions and buttons/);
}

const reply = { status: "completed", output: [{ type: "message", role: "assistant",
  content: [{ type: "output_text", text: extraction }] }] };
assert.equal(providerRecognitionText("responses", JSON.stringify(reply)), extraction);
assert.throws(() => providerRecognitionText("responses", JSON.stringify({ ...reply, status: "incomplete" })));
assert.throws(() => providerRecognitionText("chat_completions", JSON.stringify({
  choices: [{ finish_reason: "stop", message: { refusal: "Synthetic refusal" } }],
})));
assert.equal(providerRecognitionText("gemini", JSON.stringify({ candidates: [{ finishReason: "STOP",
  content: { parts: [{ thought: true, text: "ignored" }, { text: extraction }] } }] })), extraction);

const page = readFileSync(new URL("../pages/RecognitionSettingsPage.tsx", import.meta.url), "utf8");
const start = page.indexOf("  async function testConnection() {");
const end = page.indexOf("\n  function save()", start);
const copyStart = page.indexOf("const CONNECTION_TESTING =");
const copyEnd = page.indexOf("\nfunction ProviderLogo", copyStart);
assert.ok(start >= 0 && end > start && copyStart >= 0 && copyEnd > copyStart);
const makeConnectionTest = new Function(
  "cancelTest", "setValidation", "request", "prepareRecognitionConfig", "draft", "key", "setTesting", "setNotice",
  "UIImage", "Script", "requestOnlineRecognition", "CONNECTION_TEST_BUDGET_MS", "RecognitionSettingError",
  "writeDiagnostic", "onlineRecognitionFailure", "onlineRecognitionIdentity", "cancelReason",
  "ACCESS_KEY_INVALID_MESSAGE", "ACCESS_KEY_ACTIVATED_ELSEWHERE_MESSAGE", "ACCESS_KEY_FORBIDDEN_MESSAGE",
  `${page.slice(copyStart, copyEnd)}\nreturn (${page.slice(start, end).trim()});`,
);
// A failed test names a safe category (IOS-SR-04, owner 2026-11-21); a failure without one keeps the general copy.
const categories: Record<string, string> = {
  script_missing: "请先在「设置 → 授权」中激活脚本",
  script_rejected: "Access Key 无效或已失效",
  script_elsewhere: "Access Key 已使用",
  script_forbidden: "当前授权不可使用此功能",
  authorization: "连接测试失败，密钥无效或无权限",
  model: "连接测试失败，模型不可用",
  rate_limited: "连接测试失败，请求过于频繁或额度不足",
  timeout: "连接测试失败，连接超时",
  network: "连接测试失败，网络连接失败",
  invalid_response: "连接测试失败，返回内容无法识别",
  prompt: "连接测试失败，提示词下载失败",
};
const identity = { onlineProvider: "compatible", onlineProtocol: "chat_completions", onlineModel: "vision-fixture" };
const outcomes = ["success", "no_match", "cancel", "uncategorized", ...Object.keys(categories)];
for (const outcome of outcomes) {
  const notices: string[] = [];
  const busy: boolean[] = [];
  const recorded: Array<{ event: string; details: Record<string, unknown> }> = [];
  const requests: unknown[][] = [];
  const request = { current: null as AbortController | null };
  let complete!: (value: unknown) => void;
  let fail!: (error: unknown) => void;
  const response = new Promise((resolve, reject) => { complete = resolve; fail = reject; });
  const thrown = new Error("Synthetic provider message: key sk-synthetic is invalid");
  const run = makeConnectionTest(
    () => {}, () => {}, request, prepareRecognitionConfig, online, "", (value: boolean) => busy.push(value),
    (message: string) => notices.push(message), { fromFile: () => ({}) }, { directory: "/fixture" },
    (...args: unknown[]) => { requests.push(args); return response; }, 5_000, class SyntheticSettingError extends Error {},
    (event: string, details: Record<string, unknown>) => recorded.push({ event, details }),
    (error: unknown) => error === thrown && outcome in categories ? outcome : undefined,
    () => identity,
    { current: undefined },
    gateway.ACCESS_KEY_INVALID_MESSAGE, gateway.ACCESS_KEY_ACTIVATED_ELSEWHERE_MESSAGE, gateway.ACCESS_KEY_FORBIDDEN_MESSAGE,
  ) as () => Promise<void>;
  const pending = run();
  assert.deepEqual(notices, ["正在测试连接"]);
  if (outcome === "cancel") {
    request.current?.abort();
    request.current = null;
  }
  if (outcome === "uncategorized" || outcome in categories) fail(thrown);
  else complete(outcome === "no_match" ? null : { family: "pickup", fields: pickup });
  await pending;
  const expected = outcome === "success" ? "连接测试成功" : outcome === "no_match" ? "连接测试失败，识别结果不符"
    : outcome === "uncategorized" ? "连接测试失败，请检查在线识别配置" : categories[outcome];
  assert.deepEqual(notices, outcome === "cancel" ? ["正在测试连接"] : ["正在测试连接", expected], outcome);
  assert.ok(!notices.join("").includes("sk-synthetic") && !notices.join("").includes("Synthetic provider"),
    "the provider's message never reaches the Toast");
  assert.deepEqual(busy, outcome === "cancel" ? [true] : [true, false]);
  assert.equal(requests[0]?.[4], "connection_test", "the page marks its attempt as a connection test");
  assert.deepEqual(recorded, outcome === "no_match" ? [{ event: "recognition.online.validation",
    details: { trigger: "connection_test", ...identity, stage: "validation", result: "no_match" } }] : [],
    "a reply that is not the test code is recorded with the configured provider, protocol and model");
}
console.log("Online recognition settings and provider wire tests passed");

import assert from "node:assert/strict";
import test from "node:test";
import { memory } from "./state-storage-mock";
import type { Shipment } from "../models";
import { savePlatformLogin } from "../services/platform-accounts";
import { readDiagnostics, setDiagnosticsEnabled } from "../services/logger";
import { refreshJdEnhancement, resetJdExpressCacheForTest } from "../services/jd-express-enhancement";

const bill = "JD000000006789";
const sensitive = "synthetic-private-value";
const image = "https://oss.jdcloud.com/example.jpg?key=" + sensitive;
const staff = { staffName: "Fixture", phone: "13800000000" };
const list = { packageReceiveData: { orderInfos: [
  { baseOrderInfo: { customOrderNo: bill }, goodsInfos: [{ goodsName: "Example item" }] },
] } };

function setup(t: test.TestContext, semantic: "DELIVERY" | "COMPLETED" = "DELIVERY") {
  memory.clear();
  resetJdExpressCacheForTest();
  const now = Date.now();
  const row: Shipment = {
    identity: { id: "fixture", bindingSource: null, sourceOwner: "manual", sourceId: bill, phoneTail: "",
      courierCode: "JD", companyName: "JD", manuallyAdded: true, createdAtMs: now - 1000 },
    timeline: { provider: "picker", waybill: bill, courierCode: "JD", companyName: "JD", semantic,
      statusEventAtMs: now, latestTimeText: "", latestDetail: "Synthetic", tracks: [], successAtMs: now },
    updatedAtMs: now,
  };
  savePlatformLogin("jingdong", "", { kind: "web", cookies: [{ name: "pt_key", value: sensitive,
    domain: ".jd.com", path: "/", isSecure: true, isHTTPOnly: true, isSessionOnly: false }] }, "fixture");
  setDiagnosticsEnabled(true);
  t.after(() => { setDiagnosticsEnabled(false); memory.clear(); resetJdExpressCacheForTest(); });
  const calls: string[] = [];
  const fixture = {
    calls,
    contentType: "image/jpeg",
    bytes: 8,
    search: () => Response.json(list),
    staff: () => Response.json({ data: staff }),
    photo: () => Response.json({ data: null }),
    refresh: () => refreshJdEnhancement(row, undefined, true),
  };
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const method = new URL(url).pathname.split("/").at(-1)!;
    calls.push(method);
    if (method === "searchOrderNew") return fixture.search();
    if (method === "queryStaffInfoFromTrace") return fixture.staff();
    if (method === "getSignImageOssUrlWithPin") return fixture.photo();
    assert.equal(url, image);
    return { status: 200, ok: true, headers: new Headers({ "content-type": fixture.contentType }),
      data: async () => ({ size: fixture.bytes }) };
  });
  return fixture;
}

function events() {
  const entries = readDiagnostics().filter(entry => entry.event.startsWith("platform.parcel_detail."));
  const text = JSON.stringify(entries);
  for (const token of [sensitive, "oss.jdcloud.com", "Example item", staff.phone, staff.staffName, bill]) {
    assert.ok(!text.includes(token), "diagnostics must not include request or response contents");
  }
  return entries;
}

test("the recording switch gates rejected JD responses and the log keeps only a bounded code and field shape", async t => {
  const fixture = setup(t);
  fixture.search = () => Response.json({ ...list, code: "12345678", message: sensitive });
  setDiagnosticsEnabled(false);
  assert.equal(await fixture.refresh(), null);
  assert.deepEqual(events(), []);
  setDiagnosticsEnabled(true);
  assert.equal(await fixture.refresh(), null);
  assert.deepEqual(fixture.calls, ["searchOrderNew", "searchOrderNew"]);
  const [failure] = events();
  assert.equal(failure.event, "platform.parcel_detail.unavailable");
  assert.equal(failure.level, "warning");
  assert.equal(failure.details.sourceProvider, "jingdong");
  assert.equal(failure.details.stage, "jd_receiving");
  assert.equal(failure.details.result, "jd_code_rejected");
  assert.equal(failure.details.errorCategory, "upstream");
  assert.equal(failure.details.httpStatus, 200);
  assert.equal(failure.details.upstreamCode, 12345678);
  assert.equal(failure.details.valueKind, "array");
  assert.equal(failure.details.rawRecords, 1);
  for (const code of [sensitive, "123456789", 123456789, "-1234", null]) {
    fixture.search = () => Response.json({ code, error: sensitive });
    await fixture.refresh();
  }
  const rejected = events().filter(e => e.details.result === "jd_error_rejected");
  assert.equal(rejected.length, 5);
  assert.ok(rejected.every(e => e.details.valueKind === "missing" && e.details.upstreamCode === undefined));
});

test("JD receiving code one requires an actual list and never overrides explicit refusals", async t => {
  const fixture = setup(t);
  for (const denied of [{ ...list, success: false }, { ...list, error: "busy" }, {}]) {
    fixture.search = () => Response.json({ ...denied, code: 1 });
    await fixture.refresh();
  }
  assert.deepEqual(fixture.calls, Array(3).fill("searchOrderNew"));
  fixture.search = () => Response.json({ ...list, code: 1 });
  assert.equal((await fixture.refresh())?.productName, "Example item");
  assert.equal(fixture.calls.at(-1), "queryStaffInfoFromTrace");
});

test("JD network, HTTP, empty body, JSON and field-shape failures remain distinguishable and retryable", async t => {
  const fixture = setup(t);
  for (const [reason, status, respond] of [
    ["jd_network", undefined, () => { throw new Error(sensitive); }],
    ["jd_http", 503, () => new Response(sensitive, { status: 503 })],
    ["jd_empty_body", 200, () => new Response(" ")],
    ["malformed_json", 200, () => new Response(sensitive)],
    ["jd_invalid_shape", 200, () => Response.json({ packageReceiveData: { orderInfos: {} } })],
  ] as const) {
    fixture.search = respond;
    assert.equal(await fixture.refresh(), null);
    const failure = events().find(e => e.details.result === reason);
    assert.equal(failure?.details.stage, "jd_receiving", reason);
    assert.equal(failure?.details.httpStatus, status, reason);
  }
  assert.equal(events().length, 5);
  fixture.search = () => Response.json({ ...list, success: true, code: "0" });
  assert.equal((await fixture.refresh())?.productName, "Example item");
});

test("a rejected staff or photo response shows the data type and cannot advance to the next stage", async t => {
  const fixture = setup(t, "COMPLETED");
  fixture.staff = () => Response.json({ success: false, code: 200, data: staff });
  assert.equal((await fixture.refresh())?.productName, "Example item");
  assert.deepEqual(fixture.calls, ["searchOrderNew", "queryStaffInfoFromTrace"]);
  const [first] = events();
  assert.equal(first.details.stage, "jd_staff");
  assert.equal(first.details.result, "jd_success_rejected");
  assert.equal(first.details.valueKind, "object");
  fixture.staff = () => Response.json({ data: staff });
  fixture.photo = () => Response.json({ error: sensitive, data: image });
  assert.equal((await fixture.refresh())?.hasSignPhoto, false);
  const photo = events().find(e => e.details.stage === "jd_sign_photo");
  assert.equal(photo?.details.result, "jd_error_rejected");
  assert.equal(photo?.details.valueKind, "string");
  assert.equal(fixture.calls.at(-1), "getSignImageOssUrlWithPin");
});

test("code zero without staff data leaves the photo query available", async t => {
  const fixture = setup(t, "COMPLETED");
  fixture.staff = () => Response.json({ code: 0 });
  await fixture.refresh();
  assert.deepEqual(fixture.calls, ["searchOrderNew", "queryStaffInfoFromTrace", "getSignImageOssUrlWithPin"]);
  const empty = events().find(e => e.details.stage === "jd_staff");
  assert.equal(empty?.details.result, "jd_empty");
  assert.equal(empty?.details.valueKind, "missing");
});

test("valid empty JD data is a completed read, not a failed response", async t => {
  const fixture = setup(t, "COMPLETED");
  fixture.search = () => Response.json({ packageReceiveData: { orderInfos: [] } });
  fixture.staff = () => Response.json({ data: {} });
  await fixture.refresh();
  const lines = events();
  assert.deepEqual(lines.map(line => line.details.stage).sort(), ["jd_receiving", "jd_sign_photo", "jd_staff"]);
  assert.ok(lines.every(line => line.event === "platform.parcel_detail.completed" && line.details.result === "jd_empty"));
  assert.equal(lines.find(line => line.details.stage === "jd_sign_photo")?.details.valueKind, "null");
});

test("signature image rejection, download validation and local write failures do not expose a signed URL", async t => {
  const fixture = setup(t, "COMPLETED");
  const previous = { UIImage: globalThis.UIImage, FileManager: globalThis.FileManager };
  let decode = false;
  Object.assign(globalThis, {
    UIImage: { fromData: () => decode ? { width: 10, height: 10 } : null },
    FileManager: { ...previous.FileManager, temporaryDirectory: "/fixture", createDirectory: async () => {},
      writeAsData: async () => { throw new Error(sensitive); } },
  });
  t.after(() => { Object.assign(globalThis, previous); });
  fixture.photo = () => Response.json({ data: "https://invalid.example/" + sensitive });
  await fixture.refresh();
  fixture.photo = () => Response.json({ data: image });
  fixture.contentType = "text/html";
  await fixture.refresh();
  fixture.contentType = "image/jpeg";
  fixture.bytes = 0;
  await fixture.refresh();
  fixture.bytes = 8;
  await fixture.refresh();
  decode = true;
  await fixture.refresh();
  const lines = events();
  assert.equal(lines.length, 5);
  const find = (reason: string) => lines.find(e => e.details.result === reason)?.details;
  assert.equal(find("jd_image_rejected")?.stage, "jd_sign_photo");
  for (const reason of ["jd_image_type", "jd_image_size", "jd_image_decode"]) {
    assert.equal(find(reason)?.stage, "jd_sign_download");
  }
  assert.equal(find("write_failed")?.stage, "jd_sign_save");
  assert.equal(find("write_failed")?.errorCategory, "storage");
});

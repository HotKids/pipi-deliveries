import assert from "node:assert/strict";
import { memory } from "./state-storage-mock";
import { diagnosticText, readDiagnostics, setDiagnosticsEnabled, writeDiagnostic } from "../services/logger";

for (const [sourceProvider, expected] of [
  ["CaiNiao", "cainiao"], ["JingDong", "jingdong"], ["ShunFeng", "sfexpress"],
  ["shunfeng", "sfexpress"], ["sfexpress", "sfexpress"], ["DouYin", "douyin"],
]) {
  memory.clear();
  setDiagnosticsEnabled(true);
  const identity = Object.freeze({ sourceProvider });
  writeDiagnostic("detail.refresh.committed", identity);
  assert.equal(readDiagnostics()[0]?.details.sourceProvider, expected);
  assert.ok(diagnosticText().includes(`sourceProvider=${expected}`));
  assert.equal(identity.sourceProvider, sourceProvider, "log naming never rewrites business identity");
}
console.log("Automatic diagnostic source labels tests passed");

memory.clear();
setDiagnosticsEnabled(false);
const origins = { etaSource: "tb_eta_cloud", titleSource: "cn_title", imageSource: "image_cloud", linkSource: "pdd_link_cloud" };
writeDiagnostic("detail.metadata.selected", origins);
assert.ok(!diagnosticText().includes("tb_eta_cloud"));
setDiagnosticsEnabled(true);
writeDiagnostic("detail.metadata.selected", origins);
for (const [key, value] of Object.entries(origins)) assert.ok(diagnosticText().includes(key + "=" + value));
writeDiagnostic("detail.metadata.selected", { etaSource: "unknown_eta", titleSource: "synthetic", imageSource: "unknown_image_cloud",
  linkSource: "https://invalid.example/" });
assert.doesNotMatch(diagnosticText(), /unknown_eta|synthetic|unknown_image|invalid\.example/);

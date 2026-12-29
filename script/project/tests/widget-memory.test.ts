import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { Script } from "scripting";
import { memory } from "./state-storage-mock";
import { openFlows, setOpenFlows, type OpenFlowMarker } from "./open-flow-markers";
import { widgetArtworkAllowed, type WidgetProgress } from "../services/widget-memory";
import * as log from "../services/logger";
import { bundledImage } from "../components/bundled-image";
import { mediumWidgetPlacement } from "../widget/layout";
import * as runtime from "../widget/runtime";
import { widgetRunGapMs } from "../widget/telemetry";

const MiB = 1_048_576;
const root = new URL("../", import.meta.url);
const source = (path: string) => readFileSync(new URL(path, root), "utf8");

test("low headroom allows uncached courier icons but skips decorative widget artwork", () => {
  let decodes = 0;
  const device = { availableMemory: 14_000_000 };
  Object.assign(globalThis, {
    Script: { directory: "/fixture" }, Device: device,
    UIImage: { fromFile: () => ({ id: ++decodes }) },
  });
  Object.assign(Script, { env: "widget" });
  assert.ok(widgetArtworkAllowed());
  const cached = bundledImage("couriers/first.png");
  assert.ok(cached);
  device.availableMemory--;
  assert.equal(bundledImage("couriers/first.png"), cached);
  const yto = bundledImage("couriers/yto.png");
  assert.ok(yto);
  assert.equal(bundledImage("couriers/yto.png"), yto);
  assert.equal(widgetArtworkAllowed(), false);
  const vehicle = "widget/empty-delivery-vehicle.png";
  assert.equal(bundledImage(vehicle), undefined);
  device.availableMemory = 0;
  assert.equal(bundledImage(vehicle), undefined);
  assert.equal(decodes, 2);
  Object.assign(Script, { env: "index" });
  assert.ok(bundledImage(vehicle));
  Object.assign(Script, { env: "widget" });
  Object.assign(globalThis, { Device: { get availableMemory() { throw new Error("older host"); } } });
  assert.ok(widgetArtworkAllowed());
  assert.ok(bundledImage("couriers/third.png"));
  assert.equal(decodes, 4);
});

test("both widget sizes use bounded local artwork including both appearance variants", () => {
  const assets = new URL("assets/", root);
  const images = [
    ...readdirSync(new URL("couriers/", assets)).filter(name => name.endsWith(".png")).map(name => "couriers/" + name),
    "widget/empty-delivery-vehicle.png",
    ...["small", "medium"].flatMap(size => ["light", "dark"].map(theme => `widget/empty-${size}-${theme}.png`)),
  ];
  for (const file of images) {
    const png = readFileSync(new URL(file, assets));
    const width = png.readUInt32BE(16);
    const height = png.readUInt32BE(20);
    if (file.startsWith("couriers/")) assert.deepEqual([width, height], [156, 156], file);
    else assert.ok(width * height <= 640_000, file);
  }
  assert.equal(mediumWidgetPlacement(160, 10).rowCount, 3);
  for (const family of ["Small", "Medium"]) {
    const layout = source("widget/" + family + "Widget.tsx");
    assert.match(layout, /widgetArtworkAllowed\(\) \? <WidgetLineArt family="(?:small|medium)" \/> : null/);
  }
});

function reset(enabled = true) {
  memory.clear();
  log.setDiagnosticsEnabled(enabled);
  log.clearDiagnostics();
  Object.assign(globalThis, { Device: { processMemoryUsage: 19 * MiB, availableMemory: 15 * MiB } });
}

const widget = source("widget.tsx");
const run = stripTypeScriptTypes(widget.slice(widget.indexOf("async function run()"), widget.lastIndexOf("void run();")));
test("the timeline updates one marker before each stage, then flushes one completion line before handoff", async () => {
  reset();
  const checkpoints: unknown[] = [];
  const capture = () => checkpoints.push((Object.values(openFlows())[0] as OpenFlowMarker & WidgetProgress)?.widgetPhase);
  await runInNewContext(`${run}\nrun();`, {
    ...runtime, ...log, widgetRunGapMs,
    writeRuntimeCapabilities() {}, readWidgetRunAtMs: () => 0, recordWidgetRunAtMs() {},
    lastNetworkRefreshSuccessAtMs: () => 0, backgroundHostBootstrap: capture, backgroundRefreshOptions: () => ({}),
    refreshAllShipments: async () => { capture(); return { attempted: 1, succeeded: 1, failed: 0 }; },
    widgetContent() { capture(); Object.assign(globalThis.Device, { availableMemory: 9 * MiB }); },
    Widget: { family: "systemSmall", present() { assert.deepEqual(openFlows(), {}); } },
  });
  assert.deepEqual(checkpoints, ["prepare", "refresh", "render"]);
  const entries = log.readDiagnostics();
  assert.deepEqual(entries.map(line => line.event), ["widget.run.completed"]);
  assert.equal(entries[0]?.details.widgetPhase, "present");
  assert.equal(entries[0]?.details.processMemoryMiB, 19);
  assert.equal(entries[0]?.details.availableMemoryMiB, 9);
});

test("a later host reports the interrupted stage once and filters invalid marker fields", async () => {
  reset();
  const next = await import("../services/logger.ts?runtime=next") as typeof log;
  const checkpoint = log.beginDiagnosticFlow("widget.run.started", { flowId: "301", widgetSize: "medium" });
  Object.assign(globalThis.Device, { processMemoryUsage: null, availableMemory: 3 * MiB });
  checkpoint?.("render");
  const interrupted = openFlows()["301:widget.run"]!;
  const invalidMarker = { ...interrupted, widgetPhase: "private-label", processMemoryMiB: 999999, availableMemoryMiB: -1 };
  setOpenFlows({ "301:widget.run": interrupted, "302:widget.run": invalidMarker });
  next.reportUnfinishedDiagnosticFlows(Date.now() + 60_000);
  assert.equal(Object.keys(openFlows()).length, 2);
  next.reportUnfinishedDiagnosticFlows(Date.now() + 660_000);
  next.reportUnfinishedDiagnosticFlows(Date.now() + 660_000);
  next.flushDiagnostics();
  const entries = next.readDiagnostics();
  assert.equal(entries.length, 2);
  const actual = entries.find(line => line.details.flowId === "301")!;
  assert.equal(actual.event, "diagnostic.flow.unfinished");
  assert.equal(actual.details.widgetPhase, "render");
  assert.equal(actual.details.widgetSize, "medium");
  assert.equal(actual.details.availableMemoryMiB, 3);
  assert.equal(actual.details.processMemoryMiB, undefined);
  const invalid = entries.find(line => line.details.flowId === "302")!.details;
  assert.equal(invalid.widgetPhase, undefined);
  assert.equal(invalid.processMemoryMiB, undefined);
  assert.equal(invalid.availableMemoryMiB, undefined);
  assert.doesNotMatch(JSON.stringify(entries), /private-label/);
});

test("only widget events retain bounded telemetry, even when written directly", () => {
  reset();
  const fields = { widgetPhase: "render", processMemoryMiB: 0, availableMemoryMiB: 11 } as const;
  log.writeDiagnostic("account.sync.completed", { flowId: "601", ...fields });
  log.writeDiagnostic("widget.run.completed", {
    flowId: "602", ...fields, processMemoryMiB: 4.5, availableMemoryMiB: 0,
  });
  log.flushDiagnostics();
  const entries = log.readDiagnostics();
  const other = entries.find(line => line.details.flowId === "601")!.details;
  assert.equal(other.widgetPhase, undefined);
  assert.equal(other.processMemoryMiB, undefined);
  assert.equal(other.availableMemoryMiB, undefined);
  const widget = entries.find(line => line.details.flowId === "602")!.details;
  assert.equal(widget.processMemoryMiB, undefined);
  assert.equal(widget.availableMemoryMiB, 0);
});

test("recording off or restarted prevents stale checkpoints from sampling or recreating markers", () => {
  reset(false);
  let samples = 0;
  Object.assign(globalThis, { Device: { get processMemoryUsage() { samples++; return 4 * MiB; } } });
  log.beginDiagnosticFlow("widget.run.started", { flowId: "401" })?.("refresh");
  assert.equal(samples, 0);
  assert.deepEqual(openFlows(), {});
  log.setDiagnosticsEnabled(true);
  const checkpoint = log.beginDiagnosticFlow("widget.run.started", { flowId: "402" });
  assert.equal(samples, 1);
  log.setDiagnosticsEnabled(false);
  assert.deepEqual(openFlows(), {});
  log.setDiagnosticsEnabled(true);
  checkpoint?.("render");
  assert.equal(samples, 1);
  assert.deepEqual(openFlows(), {});
});

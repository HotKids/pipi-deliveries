import type { DiagnosticDetails } from "./logger";
import { sanitizeWidgetProgress, widgetProgress, type WidgetCheckpoint, type WidgetProgress } from "./widget-memory";
import { clearOpenFlowMarkers, openFlowMarkers, removeOpenFlowMarker, writeOpenFlowMarker } from "./diagnostic-store";

export type DiagnosticRuntimeHost = "app" | "widget" | "app_intent" | "shortcut";

/** The operations that record one end line with their duration and may be reported unfinished (D4). */
export const TRACKED_FLOW_EVENTS = new Set<string>([
  "platform.identity", "platform.parcel_sync", "platform.cabinet", "platform.parcel_detail", "platform.account.code",
  "cloud.pdd", "cloud.parcel.metadata", "meal.sync", "cloud.sync",
  "shortcut.screen", "shortcut.query", "shortcut.phone_tail", "activity.parcel.operation", "pickup.action",
  "recognition.online", "account.enhanced.operation", "binding.unbind", "app.startup", "home.query",
  // Top-level flows whose start is merged into their end line (D4 applied to every iOS start line, step 5).
  "refresh", "detail.refresh", "widget.run", "notification.replay", "binding.code", "binding.verify", "order.projection",
]);
export const RUNTIME_HOSTS = new Set<DiagnosticRuntimeHost>(["app", "widget", "app_intent", "shortcut"]);

/**
 * D4 (owner 2026-11-21 「开始并入终态，卡住另记（推荐）」): an operation writes no start line, only its end line with
 * its duration. While it runs, a small marker is kept on the device; a marker left by an earlier runtime and older than
 * UNFINISHED_AFTER_MS is reported as `diagnostic.flow.unfinished` when the next runtime starts, then dropped.
 * R5-NEW-11 ⑥: each marker is its own file (diagnostic-store `writeOpenFlowMarker`), so runtimes never rewrite each
 * other's markers. The shared map that builds before it kept under OPEN_FLOWS_KEY is moved into those files once.
 */
const OPEN_FLOWS_KEY = "pipi_deliveries_diagnostic_open_flows_v1";
const OPEN_FLOW_LIMIT = 32;
export const UNFINISHED_AFTER_MS = 10 * 60 * 1000;
type OpenFlow = WidgetProgress & {
  event: string; startedAtMs: number; runtime: string; host?: DiagnosticRuntimeHost;
};

function openFlowRecord(value: unknown): OpenFlow | null {
  const flow = value as Partial<OpenFlow> | null;
  if (!flow || typeof flow !== "object" || typeof flow.event !== "string" || !TRACKED_FLOW_EVENTS.has(flow.event) ||
      typeof flow.startedAtMs !== "number" || !Number.isFinite(flow.startedAtMs) ||
      typeof flow.runtime !== "string") return null;
  return { event: flow.event, startedAtMs: flow.startedAtMs, runtime: flow.runtime,
    ...(flow.event === "widget.run" ? sanitizeWidgetProgress(flow) : {}),
    ...(RUNTIME_HOSTS.has(flow.host as DiagnosticRuntimeHost) ? { host: flow.host } : {}) };
}

function openFlowFile(flowId: string, event: string): string {
  return `${flowId}-${event}.json`;
}

/** Update only this run's marker. WidgetKit can stop the host before it writes a completion line. */
export function recordOpenFlow(flowId: string, flow: OpenFlow, active?: () => boolean): WidgetCheckpoint | undefined {
  if (!TRACKED_FLOW_EVENTS.has(flow.event)) return;
  const widget = flow.event === "widget.run";
  const name = openFlowFile(flowId, flow.event);
  const { event, startedAtMs, runtime, host } = flow;
  const base = { event, startedAtMs, runtime, host, ...(widget ? sanitizeWidgetProgress({ widgetSize: flow.widgetSize }) : {}) };
  const write = (progress?: WidgetProgress) => writeOpenFlowMarker(name, JSON.stringify({ ...base, ...progress }));
  try {
    write(widget ? widgetProgress("prepare") : undefined);
    const flows = readOpenFlows();
    if (flows.length > OPEN_FLOW_LIMIT) {
      flows.sort((left, right) => left.flow.startedAtMs - right.flow.startedAtMs);
      for (const { name } of flows.slice(0, flows.length - OPEN_FLOW_LIMIT)) removeOpenFlowMarker(name);
    }
  } catch { /* A lost marker only loses an unfinished report. */ }
  if (!widget || !active) return;
  return phase => {
    try {
      if (!active()) return;
      const progress = widgetProgress(phase);
      write(progress);
      return progress;
    } catch { /* Optional diagnostics never block presentation. */ }
  };
}

/** The open markers by file name, with their flow id. */
export function readOpenFlows(): { name: string; flowId: string; flow: OpenFlow }[] {
  const flows: { name: string; flowId: string; flow: OpenFlow }[] = [];
  for (const { name, text } of openFlowMarkers()) {
    let flow: OpenFlow | null = null;
    try { flow = openFlowRecord(JSON.parse(text)); } catch { /* A marker being written is read again later. */ }
    const flowId = name.slice(0, name.indexOf("-"));
    if (flow && name === openFlowFile(flowId, flow.event)) flows.push({ name, flowId, flow });
  }
  return flows;
}

export function clearOpenFlows(): void {
  try { clearOpenFlowMarkers(); } catch { /* A lost marker only loses an unfinished report. */ }
  try { Storage.remove(OPEN_FLOWS_KEY, { shared: true }); } catch { /* Moved or dropped by the next report. */ }
}

/**
 * Moves the shared map of builds before R5-NEW-11 ⑥ into marker files, once, so what such a build left open is still
 * reported. Entries were keyed by `<flowId>:<event>`, or by the flow id alone before that keying.
 */
export function migrateLegacyOpenFlows(): void {
  let raw: unknown;
  try { raw = Storage.get<string>(OPEN_FLOWS_KEY, { shared: true }); } catch { return; }
  if (raw == null) return;
  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) as unknown : null;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        const flowId = key.split(":")[0]!;
        const flow = openFlowRecord(value);
        if (!flow || !/^\d{1,17}$/.test(flowId) || key !== flowId && key !== `${flowId}:${flow.event}`) continue;
        writeOpenFlowMarker(openFlowFile(flowId, flow.event), JSON.stringify(flow));
      }
    }
    Storage.remove(OPEN_FLOWS_KEY, { shared: true });
  } catch { /* The next runtime moves what is left. */ }
}

export function closeDiagnosticFlow(flowId: string, event: string): void {
  try { removeOpenFlowMarker(openFlowFile(flowId, event)); }
  catch { /* A marker left behind is reported once by a later runtime. */ }
}

/**
 * D4 for the flows that used to write their own start line (owner 2026-11-21 「开始并入终态，卡住另记（推荐）」, applied
 * to every iOS start line in step 5): the start's details are kept in memory and merged into the first end line of the
 * same flow, which then carries the start's evidence, the end's own values and the flow's duration. A family names its
 * end events and the detail keys that tie an end line to its start. A `marker` family also keeps the device-local
 * marker, so a flow an earlier runtime left unfinished is reported at the next host start.
 */
export type DiagnosticStartEvent =
  | "refresh.started" | "refresh.wait.started" | "detail.refresh.started" | "detail.refresh.stage_started"
  | "refresh.stage.started" | "account.sync.started" | "order.projection.started" | "binding.code.started"
  | "binding.verify.started" | "notification.replay.started" | "widget.run.started" | "alignment.started";

export type StartFamily = Readonly<{
  family: string;
  ends: readonly string[];
  keys: readonly (keyof DiagnosticDetails)[];
  marker?: true;
}>;

export const START_FAMILIES: Readonly<Record<DiagnosticStartEvent, StartFamily>> = {
  "refresh.started": { family: "refresh", ends: ["refresh.succeeded", "refresh.failed"], keys: ["flowId"], marker: true },
  "refresh.wait.started": { family: "refresh.wait", ends: ["refresh.wait.completed", "refresh.failed"], keys: ["flowId"] },
  "detail.refresh.started": {
    family: "detail.refresh", ends: ["detail.refresh.committed", "detail.refresh.skipped", "detail.refresh.failed"],
    keys: ["flowId"], marker: true,
  },
  "detail.refresh.stage_started": {
    family: "detail.refresh.stage",
    ends: ["detail.refresh.stage_succeeded", "detail.refresh.stage_failed", "detail.refresh.stage_skipped"],
    keys: ["flowId", "stage", "waybillTail"],
  },
  "refresh.stage.started": {
    family: "refresh.stage", ends: ["refresh.stage.succeeded", "refresh.stage.failed", "refresh.stage.skipped"],
    keys: ["flowId", "stage", "waybillTail"],
  },
  "account.sync.started": { family: "account.sync", ends: ["account.sync.completed", "account.sync.failed"], keys: ["flowId", "stage"] },
  "order.projection.started": {
    family: "order.projection",
    ends: ["order.projection.extracted", "order.projection.empty", "order.projection.failed", "order.projection.rejected",
      "order.projection.skipped"],
    keys: ["flowId", "ownerFingerprint"], marker: true,
  },
  "binding.code.started": { family: "binding.code", ends: ["binding.code.succeeded", "binding.code.failed"], keys: ["flowId"], marker: true },
  "binding.verify.started": {
    family: "binding.verify", ends: ["binding.verify.succeeded", "binding.verify.failed"], keys: ["flowId"], marker: true,
  },
  "notification.replay.started": {
    family: "notification.replay", ends: ["notification.replay.completed"], keys: ["flowId"], marker: true,
  },
  "widget.run.started": { family: "widget.run", ends: ["widget.run.completed"], keys: ["flowId"], marker: true },
  "alignment.started": { family: "alignment", ends: ["alignment.completed"], keys: ["flowId"] },
};
export const STARTS_BY_END = new Map<string, StartFamily[]>();
for (const family of Object.values(START_FAMILIES)) {
  for (const end of family.ends) STARTS_BY_END.set(end, [...(STARTS_BY_END.get(end) || []), family]);
}

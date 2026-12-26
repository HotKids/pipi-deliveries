import type { WidgetPresentationKind } from "../widget/runtime";

// All widget artwork is bundled. The largest PNG is below 640,000 pixels (checked at build time),
// so one RGBA decode fits well inside a third of this headroom.
const MIN_ARTWORK_HEADROOM = 14_000_000;

function memoryBytes(field: "availableMemory" | "processMemoryUsage"): number | undefined {
  try {
    const bytes = Device[field];
    if (typeof bytes === "number" && Number.isFinite(bytes) && bytes >= 0) return bytes;
  } catch { /* Older hosts may not expose a memory estimate. */ }
  return undefined;
}

export function widgetArtworkAllowed(): boolean {
  const available = memoryBytes("availableMemory");
  return available == null || available >= MIN_ARTWORK_HEADROOM;
}

export const WIDGET_SIZES = new Set<string>(["small", "medium", "unsupported"]);
export type WidgetProgress = {
  widgetSize?: WidgetPresentationKind;
  widgetPhase?: "prepare" | "refresh" | "render" | "present";
  processMemoryMiB?: number;
  availableMemoryMiB?: number;
};

export function sanitizeWidgetProgress(input: WidgetProgress): WidgetProgress {
  const progress: WidgetProgress = {};
  if (input.widgetSize && WIDGET_SIZES.has(input.widgetSize)) progress.widgetSize = input.widgetSize;
  const phase = input.widgetPhase;
  if (phase === "prepare" || phase === "refresh" || phase === "render" || phase === "present") progress.widgetPhase = phase;
  for (const key of ["processMemoryMiB", "availableMemoryMiB"] as const) {
    const value = input[key];
    if (value != null && Number.isInteger(value) && value >= 0 && value <= 4096) progress[key] = value;
  }
  return progress;
}

export type WidgetCheckpoint = (phase: NonNullable<WidgetProgress["widgetPhase"]>) => WidgetProgress | undefined;

export function widgetProgress(phase: NonNullable<WidgetProgress["widgetPhase"]>): WidgetProgress {
  const used = memoryBytes("processMemoryUsage");
  const available = memoryBytes("availableMemory");
  return sanitizeWidgetProgress({
    widgetPhase: phase,
    processMemoryMiB: used == null ? undefined : Math.round(used / 1_048_576),
    availableMemoryMiB: available == null ? undefined : Math.round(available / 1_048_576),
  });
}

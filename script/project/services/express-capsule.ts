import * as Scripting from "scripting";

type Ink = { height: number; offset: number; width: number };
type Metrics = Pick<Scripting.TextMetrics, "width" | "actualBoundingBoxAscent" | "actualBoundingBoxDescent"
  | "fontBoundingBoxAscent" | "fontBoundingBoxDescent">;

export function capsuleInk(metrics: Metrics): Ink {
  const { actualBoundingBoxAscent: top, actualBoundingBoxDescent: bottom } = metrics;
  return {
    height: top + bottom,
    offset: (metrics.fontBoundingBoxAscent - metrics.fontBoundingBoxDescent - top + bottom) / 2,
    width: metrics.width,
  };
}

export function measureInk(text: string, font: number | "body"): Ink {
  // Older Scripting hosts lack synchronous text metrics. Keep their text legible.
  if (typeof Scripting.CanvasRenderingContext === "function") {
    const context = new Scripting.CanvasRenderingContext();
    context.font = font;
    const ink = capsuleInk(context.measureText(text));
    if (ink.height > 0 && Number.isFinite(ink.offset)) return ink;
  }
  return { height: font === "body" ? 17 : font, offset: 0, width: 0 };
}

export function fitStatusInk(word: Ink, available: number): Ink {
  const scale = word.width > 0 ? Math.max(0.75, Math.min(1, available / word.width)) : 1;
  return { height: word.height * scale, offset: word.offset * scale, width: word.width * scale };
}

import * as Scripting from "scripting";

type Ink = { height: number; width: number };
type Metrics = Pick<Scripting.TextMetrics, "width" | "actualBoundingBoxAscent" | "actualBoundingBoxDescent">;

// Canvas and the native Text view do not share a baseline. Use only the glyph bounds for sizing.
export function capsuleInk(metrics: Metrics, fontSize: number): Ink {
  const height = metrics.actualBoundingBoxAscent + metrics.actualBoundingBoxDescent;
  return {
    height: height > 0 && height <= fontSize ? height : fontSize,
    width: Number.isFinite(metrics.width) && metrics.width > 0 ? metrics.width : 0,
  };
}

export function measureInk(text: string, font: number | "body"): Ink {
  const fontSize = font === "body" ? 17 : font;
  if (typeof Scripting.CanvasRenderingContext === "function") {
    const context = new Scripting.CanvasRenderingContext();
    context.font = font;
    return capsuleInk(context.measureText(text), fontSize);
  }
  return { height: fontSize, width: 0 };
}

export function fitStatusInk(word: Ink, available: number): Ink {
  const scale = word.width > 0 ? Math.max(0.75, Math.min(1, available / word.width)) : 1;
  return { height: word.height * scale, width: word.width * scale };
}

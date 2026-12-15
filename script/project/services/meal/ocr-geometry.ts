import type { PickupOcrBlock } from "./pickup-types";

export type VisionBoundingBox = {
  x: number;
  y: number;
  width: number;
  height: number;
};

// Keep identical text at different positions and ambiguous observations without geometry.
export function uniqueVisionCandidates<T extends { content: string; boundingBox: VisionBoundingBox }>(
  candidates: readonly T[],
): T[] {
  const seen = new Set<string>();
  return candidates.filter(({ content, boundingBox: box }) => {
    if (!box) return true;
    const { x, y, width, height } = box;
    if (width <= 0 || height <= 0 || ![x, y, width, height].every(Number.isFinite)) return true;
    const key = JSON.stringify([content, x, y, width, height]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function visionBoundingBoxToOcrBlock(
  text: string,
  boundingBox: VisionBoundingBox,
  imageWidth: number,
  imageHeight: number,
): PickupOcrBlock {
  return {
    text,
    left: boundingBox.x * imageWidth,
    top: (1 - boundingBox.y - boundingBox.height) * imageHeight,
    right: (boundingBox.x + boundingBox.width) * imageWidth,
    bottom: (1 - boundingBox.y) * imageHeight,
  };
}

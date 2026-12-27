/**
 * The main colours of a picture, as hex values with their share of it. A model
 * handed "#1B2A4A 38%" builds closer to a reference than one asked to match its
 * look. The idea of giving the model a short colour list comes from roblox-ai's
 * palette command (MIT, see THIRD_PARTY_NOTICES.md); this is Wright's own median cut.
 */
import jpeg from "jpeg-js";
import type { ToolImageMediaType } from "../../agent/types.js";
import { decodePng, shrink, type Pixels } from "./png.js";

export interface PaletteColour {
  hex: string;
  /** Share of the drawn (not see-through) pixels, 0 to 1. */
  share: number;
}

/** The picture is shrunk to this before counting, so a large screenshot costs the same as a thumbnail. */
const SAMPLE_SIDE = 160;
/** Alpha at or above this counts as drawn. */
const OPAQUE = 128;
const MAX_JPEG_MB = 256;

/** Pixels of a PNG or JPEG, or null for anything this cannot read (WebP, 16-bit or palette PNGs). */
export function decodePicture(bytes: Buffer, mediaType?: ToolImageMediaType): Pixels | null {
  if (mediaType !== "image/jpeg") {
    const png = decodePng(bytes);
    if (png || mediaType === "image/png") return png;
  }
  if (bytes.length < 3 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return null;
  try {
    const decoded = jpeg.decode(bytes, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: MAX_JPEG_MB });
    return { width: decoded.width, height: decoded.height, data: Buffer.from(decoded.data.buffer, decoded.data.byteOffset, decoded.data.byteLength) };
  } catch {
    return null;
  }
}

const hex = (value: number) => Math.round(value).toString(16).padStart(2, "0").toUpperCase();

/** Up to `count` colours, most common first. Empty for a picture with nothing drawn. */
export function paletteOf(pixels: Pixels, count = 6): PaletteColour[] {
  const sample = shrink(pixels, SAMPLE_SIDE);
  const colours: Array<[number, number, number]> = [];
  for (let at = 0; at < sample.data.length; at += 4) {
    if (sample.data[at + 3]! >= OPAQUE) colours.push([sample.data[at]!, sample.data[at + 1]!, sample.data[at + 2]!]);
  }
  if (!colours.length) return [];
  const boxes = [colours];
  while (boxes.length < Math.max(1, Math.min(count, 12))) {
    // Split the box whose widest channel, weighted by its size, is largest.
    let best = -1, bestScore = 0, bestChannel = 0;
    boxes.forEach((box, index) => {
      if (box.length < 2) return;
      for (let channel = 0; channel < 3; channel++) {
        let low = 255, high = 0;
        for (const colour of box) { low = Math.min(low, colour[channel]!); high = Math.max(high, colour[channel]!); }
        const score = (high - low) * Math.sqrt(box.length);
        if (score > bestScore) { best = index; bestScore = score; bestChannel = channel; }
      }
    });
    if (best < 0) break;
    const box = boxes[best]!.sort((a, b) => a[bestChannel]! - b[bestChannel]!);
    // Split near the median, but never inside a run of one value, so a flat colour stays whole.
    const median = box[box.length >> 1]![bestChannel]!;
    let cut = box.findIndex((colour) => colour[bestChannel]! >= median);
    if (cut <= 0) cut = box.findIndex((colour) => colour[bestChannel]! > median);
    boxes.splice(best, 1, box.slice(0, cut), box.slice(cut));
  }
  const merged = new Map<string, number>();
  for (const box of boxes) {
    let red = 0, green = 0, blue = 0;
    for (const colour of box) { red += colour[0]; green += colour[1]; blue += colour[2]; }
    const key = `#${hex(red / box.length)}${hex(green / box.length)}${hex(blue / box.length)}`;
    merged.set(key, (merged.get(key) ?? 0) + box.length);
  }
  return [...merged].map(([key, size]) => ({ hex: key, share: size / colours.length }))
    .filter((colour) => colour.share >= 0.01)
    .sort((a, b) => b.share - a.share);
}

/** "#1B2A4A 38%, #F2C14E 21%, …", or "" when there is nothing to list. */
export function formatPalette(colours: PaletteColour[]): string {
  return colours.map((colour) => `${colour.hex} ${Math.max(1, Math.round(colour.share * 100))}%`).join(", ");
}

/** The palette line for a picture's bytes, or "" when it cannot be read. */
export function paletteLine(bytes: Buffer, mediaType?: ToolImageMediaType, count = 6): string {
  const pixels = decodePicture(bytes, mediaType);
  return pixels ? formatPalette(paletteOf(pixels, count)) : "";
}

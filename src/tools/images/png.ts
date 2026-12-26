/**
 * Just enough PNG to check and tidy a generated picture without a decoder
 * dependency: 8-bit RGB or RGBA, not interlaced, which is what image models
 * return. Anything else is reported as unreadable and left untouched.
 */
import { crc32, deflateSync, inflateSync } from "node:zlib";

export interface Pixels {
  width: number;
  height: number;
  /** RGBA, four bytes a pixel, rows from the top. */
  data: Buffer;
}

export interface PictureFacts {
  width: number;
  height: number;
  /** Share of pixels that are fully see-through, 0 to 100. */
  transparentPercent: number;
  cornersTransparent: boolean;
  /** The box around everything that is drawn; null for an empty picture. */
  subject: { x: number; y: number; width: number; height: number } | null;
  /** How much of the frame that box covers, 0 to 100. */
  subjectPercent: number;
  /** Something drawn reaches the edge of the frame, so it may be cut off. */
  touchesEdge: boolean;
}

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_PIXELS = 4096 * 4096;
/** Alpha below this counts as see-through. */
const CLEAR = 16;

export function isPng(bytes: Buffer): boolean {
  return bytes.length >= 33 && bytes.subarray(0, 8).equals(SIGNATURE);
}

/** The picture's pixels, or null when it is not a PNG this reader handles. */
export function decodePng(bytes: Buffer): Pixels | null {
  if (!isPng(bytes)) return null;
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  const depth = bytes[24], colourType = bytes[25], interlace = bytes[28];
  if (depth !== 8 || (colourType !== 6 && colourType !== 2) || interlace !== 0) return null;
  if (width === 0 || height === 0 || width * height > MAX_PIXELS) return null;
  const chunks: Buffer[] = [];
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.subarray(offset + 4, offset + 8).toString("latin1");
    if (type === "IDAT") chunks.push(bytes.subarray(offset + 8, offset + 8 + length));
    if (type === "IEND") break;
    offset += 12 + length;
  }
  const channels = colourType === 6 ? 4 : 3;
  const stride = width * channels;
  let raw: Buffer;
  try { raw = inflateSync(Buffer.concat(chunks)); } catch { return null; }
  if (raw.length < height * (stride + 1)) return null;
  const data = Buffer.alloc(width * height * 4);
  let previous = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const start = y * (stride + 1);
    const filter = raw[start]!;
    if (filter > 4) return null;
    const line = Buffer.from(raw.subarray(start + 1, start + 1 + stride));
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? line[x - channels]! : 0;
      const up = previous[x]!;
      const upLeft = x >= channels ? previous[x - channels]! : 0;
      let predicted = 0;
      if (filter === 1) predicted = left;
      else if (filter === 2) predicted = up;
      else if (filter === 3) predicted = (left + up) >> 1;
      else if (filter === 4) {
        const estimate = left + up - upLeft;
        const a = Math.abs(estimate - left), b = Math.abs(estimate - up), c = Math.abs(estimate - upLeft);
        predicted = a <= b && a <= c ? left : b <= c ? up : upLeft;
      }
      line[x] = (line[x]! + predicted) & 0xff;
    }
    for (let x = 0; x < width; x++) {
      const from = x * channels, to = (y * width + x) * 4;
      data[to] = line[from]!;
      data[to + 1] = line[from + 1]!;
      data[to + 2] = line[from + 2]!;
      data[to + 3] = channels === 4 ? line[from + 3]! : 255;
    }
    previous = line;
  }
  return { width, height, data };
}

function chunk(type: string, body: Buffer): Buffer {
  const typed = Buffer.concat([Buffer.from(type, "latin1"), body]);
  const frame = Buffer.alloc(typed.length + 8);
  frame.writeUInt32BE(body.length, 0);
  typed.copy(frame, 4);
  frame.writeUInt32BE(crc32(typed) >>> 0, typed.length + 4);
  return frame;
}

export function encodePng(pixels: Pixels): Buffer {
  const stride = pixels.width * 4;
  const rows = Buffer.alloc(pixels.height * (stride + 1));
  for (let y = 0; y < pixels.height; y++) pixels.data.copy(rows, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(pixels.width, 0);
  header.writeUInt32BE(pixels.height, 4);
  header.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([SIGNATURE, chunk("IHDR", header), chunk("IDAT", deflateSync(rows, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

export function describePixels(pixels: Pixels): PictureFacts {
  const { width, height, data } = pixels;
  let clear = 0, left = width, top = height, right = -1, bottom = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3]! < CLEAR) { clear++; continue; }
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
    }
  }
  const alphaAt = (x: number, y: number) => data[(y * width + x) * 4 + 3]!;
  const subject = right < 0 ? null : { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
  return {
    width, height,
    transparentPercent: Math.round(clear / (width * height) * 100),
    cornersTransparent: [alphaAt(0, 0), alphaAt(width - 1, 0), alphaAt(0, height - 1), alphaAt(width - 1, height - 1)].every((alpha) => alpha < CLEAR),
    subject,
    subjectPercent: subject ? Math.round(subject.width * subject.height / (width * height) * 100) : 0,
    touchesEdge: !!subject && (left === 0 || top === 0 || right === width - 1 || bottom === height - 1),
  };
}

/** The part of the picture inside a box. */
export function crop(pixels: Pixels, x: number, y: number, width: number, height: number): Pixels {
  const data = Buffer.alloc(width * height * 4);
  for (let row = 0; row < height; row++) {
    const from = ((y + row) * pixels.width + x) * 4;
    pixels.data.copy(data, row * width * 4, from, from + width * 4);
  }
  return { width, height, data };
}

/** Centre the picture on a see-through square, with a margin given as a share of its longer side. */
export function padToSquare(pixels: Pixels, margin: number): Pixels {
  const side = Math.round(Math.max(pixels.width, pixels.height) * (1 + margin * 2));
  const data = Buffer.alloc(side * side * 4);
  const offsetX = Math.floor((side - pixels.width) / 2), offsetY = Math.floor((side - pixels.height) / 2);
  for (let row = 0; row < pixels.height; row++) {
    pixels.data.copy(data, ((offsetY + row) * side + offsetX) * 4, row * pixels.width * 4, (row + 1) * pixels.width * 4);
  }
  return { width: side, height: side, data };
}

/** Shrink so the longer side is at most `maxSide`. Colours are weighted by alpha, so see-through edges do not darken. */
export function shrink(pixels: Pixels, maxSide: number): Pixels {
  const scale = maxSide / Math.max(pixels.width, pixels.height);
  if (scale >= 1) return pixels;
  const width = Math.max(1, Math.round(pixels.width * scale)), height = Math.max(1, Math.round(pixels.height * scale));
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    const fromY = Math.floor(y * pixels.height / height), toY = Math.max(fromY + 1, Math.floor((y + 1) * pixels.height / height));
    for (let x = 0; x < width; x++) {
      const fromX = Math.floor(x * pixels.width / width), toX = Math.max(fromX + 1, Math.floor((x + 1) * pixels.width / width));
      let red = 0, green = 0, blue = 0, alpha = 0;
      for (let sourceY = fromY; sourceY < toY; sourceY++) {
        for (let sourceX = fromX; sourceX < toX; sourceX++) {
          const at = (sourceY * pixels.width + sourceX) * 4;
          const weight = pixels.data[at + 3]!;
          red += pixels.data[at]! * weight;
          green += pixels.data[at + 1]! * weight;
          blue += pixels.data[at + 2]! * weight;
          alpha += weight;
        }
      }
      if (alpha === 0) continue;
      const to = (y * width + x) * 4;
      data[to] = Math.round(red / alpha);
      data[to + 1] = Math.round(green / alpha);
      data[to + 2] = Math.round(blue / alpha);
      data[to + 3] = Math.round(alpha / ((toY - fromY) * (toX - fromX)));
    }
  }
  return { width, height, data };
}

/** 3x5 digits for numbering a contact sheet, one row of bits each. */
const DIGITS = ["111101101101111", "010110010010111", "111001111100111", "111001111001111", "101101111001001", "111100111001111", "111100111101111", "111001001001001", "111101111101111", "111101111001111"];

function fill(target: Pixels, x: number, y: number, width: number, height: number, rgba: readonly [number, number, number, number]): void {
  for (let row = Math.max(0, y); row < Math.min(target.height, y + height); row++) {
    for (let column = Math.max(0, x); column < Math.min(target.width, x + width); column++) {
      const at = (row * target.width + column) * 4;
      target.data[at] = rgba[0]; target.data[at + 1] = rgba[1]; target.data[at + 2] = rgba[2]; target.data[at + 3] = rgba[3];
    }
  }
}

/** Draw `source` over `target` at (x, y), blending by the source's alpha. */
function blit(target: Pixels, source: Pixels, x: number, y: number): void {
  for (let row = 0; row < source.height; row++) {
    for (let column = 0; column < source.width; column++) {
      const tx = x + column, ty = y + row;
      if (tx < 0 || ty < 0 || tx >= target.width || ty >= target.height) continue;
      const from = (row * source.width + column) * 4, to = (ty * target.width + tx) * 4;
      const alpha = source.data[from + 3]! / 255;
      for (let channel = 0; channel < 3; channel++) target.data[to + channel] = Math.round(source.data[from + channel]! * alpha + target.data[to + channel]! * (1 - alpha));
    }
  }
}

function label(target: Pixels, number: number, x: number, y: number): void {
  const text = String(number), scale = 3;
  fill(target, x, y, text.length * 4 * scale + scale, 7 * scale, [20, 20, 24, 255]);
  [...text].forEach((digit, index) => {
    const bits = DIGITS[Number(digit)]!;
    for (let bit = 0; bit < 15; bit++) {
      if (bits[bit] === "1") fill(target, x + scale * 2 + (index * 4 + (bit % 3)) * scale, y + scale + Math.floor(bit / 3) * scale, scale, scale, [255, 255, 255, 255]);
    }
  });
}

/**
 * Many pictures in one image, numbered in reading order from `first`, so a
 * model can look through a library in one attachment instead of several.
 * An unreadable picture leaves its cell empty but keeps its number.
 */
export function contactSheet(pictures: ReadonlyArray<Pixels | null>, first = 1, cell = 128, columns = 4): Pixels {
  const rows = Math.max(1, Math.ceil(pictures.length / columns));
  const sheet: Pixels = { width: Math.min(columns, Math.max(1, pictures.length)) * cell, height: rows * cell, data: Buffer.alloc(0) };
  sheet.data = Buffer.alloc(sheet.width * sheet.height * 4);
  fill(sheet, 0, 0, sheet.width, sheet.height, [58, 60, 68, 255]);
  pictures.forEach((picture, index) => {
    const x = (index % columns) * cell, y = Math.floor(index / columns) * cell;
    fill(sheet, x + 2, y + 2, cell - 4, cell - 4, [74, 77, 88, 255]);
    if (picture) {
      const small = shrink(picture, cell - 16);
      blit(sheet, small, x + Math.floor((cell - small.width) / 2), y + Math.floor((cell - small.height) / 2));
    }
    label(sheet, first + index, x + 4, y + 4);
  });
  return sheet;
}

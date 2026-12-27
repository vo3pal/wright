/**
 * Generates Wright's app icons without native dependencies.
 *
 * The mark is a one-color geometric "W" (Catppuccin Blue on transparent),
 * recognizable at 16px and free of Roblox trade dress.
 * Outputs PNGs plus Windows .ico and macOS .icns into src-tauri/icons/.
 *
 * Run: node scripts/generate-icons.mjs
 */
import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ICONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "src-tauri", "icons");

// Catppuccin Mocha Blue
const MARK = [0x89, 0xb4, 0xfa];

// Geometric W as four capsule segments in normalized coordinates.
const SEGMENTS = [
  [0.17, 0.18, 0.34, 0.82],
  [0.34, 0.82, 0.5, 0.44],
  [0.5, 0.44, 0.66, 0.82],
  [0.66, 0.82, 0.83, 0.18],
];
const STROKE = 0.115; // half-width of the stroke, normalized

function distToSegment(px, py, [x1, y1, x2, y2]) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  let t = lenSq === 0 ? 0 : ((px - x1) * dx + (py - y1) * dy) / lenSq;
  t = Math.max(0, Math.min(1, t));
  const cx = x1 + t * dx;
  const cy = y1 + t * dy;
  return Math.hypot(px - cx, py - cy);
}

function rasterize(size) {
  const data = Buffer.alloc(size * size * 4);
  const aa = 1.5 / size; // anti-alias band in normalized units
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const px = (x + 0.5) / size;
      const py = (y + 0.5) / size;
      let min = Infinity;
      for (const seg of SEGMENTS) min = Math.min(min, distToSegment(px, py, seg));
      const alpha = Math.max(0, Math.min(1, (STROKE - min) / aa + 0.5));
      const i = (y * size + x) * 4;
      data[i] = MARK[0];
      data[i + 1] = MARK[1];
      data[i + 2] = MARK[2];
      data[i + 3] = Math.round(alpha * 255);
    }
  }
  return data;
}

// ─── PNG ────────────────────────────────────────────────────────────────────

function crc32(buf) {
  let table = crc32.table;
  if (!table) {
    table = crc32.table = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c;
    }
  }
  let crc = -1;
  for (let i = 0; i < buf.length; i++) crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ -1) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function encodePng(rgba, size) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0; // filter: none
    rgba.copy(raw, rowStart + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// ─── ICO / ICNS containers (PNG payloads) ────────────────────────────────────

function encodeIco(pngs) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(pngs.length, 4);
  let offset = 6 + pngs.length * 16;
  const entries = [];
  for (const { png, size } of pngs) {
    const entry = Buffer.alloc(16);
    entry[0] = size >= 256 ? 0 : size;
    entry[1] = size >= 256 ? 0 : size;
    entry.writeUInt16LE(1, 4); // planes
    entry.writeUInt16LE(32, 6); // bpp
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    entries.push(entry);
    offset += png.length;
  }
  return Buffer.concat([header, ...entries, ...pngs.map((p) => p.png)]);
}

function encodeIcns(pngs) {
  // ic07=128, ic08=256, ic09=512
  const typeFor = { 128: "ic07", 256: "ic08", 512: "ic09" };
  const blocks = [];
  for (const { png, size } of pngs) {
    const type = typeFor[size];
    if (!type) continue;
    const block = Buffer.alloc(8);
    block.write(type, 0, "ascii");
    block.writeUInt32BE(png.length + 8, 4);
    blocks.push(block, png);
  }
  const total = blocks.reduce((n, b) => n + b.length, 8);
  const header = Buffer.alloc(8);
  header.write("icns", 0, "ascii");
  header.writeUInt32BE(total, 4);
  return Buffer.concat([header, ...blocks]);
}

// ─── generate ───────────────────────────────────────────────────────────────

mkdirSync(ICONS_DIR, { recursive: true });
const sizes = [32, 128, 256, 512];
const pngs = sizes.map((size) => ({ size, png: encodePng(rasterize(size), size) }));

writeFileSync(join(ICONS_DIR, "32x32.png"), pngs[0].png);
writeFileSync(join(ICONS_DIR, "128x128.png"), pngs[1].png);
writeFileSync(join(ICONS_DIR, "128x128@2x.png"), pngs[2].png);
writeFileSync(join(ICONS_DIR, "icon.png"), pngs[3].png);
writeFileSync(
  join(ICONS_DIR, "icon.ico"),
  encodeIco([pngs[0], pngs[1], pngs[2]]),
);
writeFileSync(
  join(ICONS_DIR, "icon.icns"),
  encodeIcns([pngs[1], pngs[2], pngs[3]]),
);
console.log(`Icons written to ${ICONS_DIR}`);

#!/usr/bin/env node
/**
 * Zero-dependency PNG icon generator for Brisktab.
 * Generates crisp anti-aliased 16, 32, 48, and 128px PNG icons using node:zlib.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.join(__dirname, '..', 'extension', 'icons');
const PLUGIN_ASSETS = path.join(__dirname, '..', 'antigravity-plugin', 'assets');

// CRC32 table for PNG chunks
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.allocUnsafe(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.allocUnsafe(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.allocUnsafe((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function clamp(v, lo = 0, hi = 1) {
  return Math.max(lo, Math.min(hi, v));
}

function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

// Signed distance to rounded box centered at (0,0) with half-size (bx,by) and radius r
function sdRoundedBox(x, y, bx, by, r) {
  const qx = Math.abs(x) - bx + r;
  const qy = Math.abs(y) - by + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

// Signed distance to a line segment
function sdSegment(px, py, ax, ay, bx, by) {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const h = clamp((pax * bax + pay * bay) / (bax * bax + bay * bay));
  return Math.hypot(pax - bax * h, pay - bay * h);
}

function renderIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const aa = 1.6 / size;

  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      // Normalized coords in [-1, 1]
      const x = ((px + 0.5) / size) * 2 - 1;
      const y = ((py + 0.5) / size) * 2 - 1;

      const dBg = sdRoundedBox(x, y, 0.88, 0.88, 0.36);
      const bgAlpha = 1 - smoothstep(-aa, aa, dBg);
      if (bgAlpha <= 0.001) continue;

      // Deep space indigo -> electric cyan-violet gradient
      const gradT = clamp((x * 0.45 + y * 0.55 + 1) * 0.5);
      let r = 18 + gradT * 24;
      let g = 22 + gradT * 18;
      let b = 46 + gradT * 42;

      // Subtle glowing aura behind emblem
      const glow = Math.exp(-(x * x + (y + 0.05) * (y + 0.05)) * 2.6);
      r += glow * 35;
      g += glow * 95;
      b += glow * 155;

      // Crisp inner border highlight
      const border = Math.exp(-Math.pow((dBg + 0.03) / 0.035, 2)) * 0.35;
      r += border * 120;
      g += border * 185;
      b += border * 255;

      // Brisktab double forward chevron (»): speed
      const c1 = Math.min(
        sdSegment(x, y, -0.38, -0.4, 0.02, 0.0),
        sdSegment(x, y, 0.02, 0.0, -0.38, 0.4)
      );
      const c2 = Math.min(
        sdSegment(x, y, -0.02, -0.4, 0.38, 0.0),
        sdSegment(x, y, 0.38, 0.0, -0.02, 0.4)
      );
      const dGlyph = Math.min(c1, c2) - 0.1;
      const glyphMask = 1 - smoothstep(-aa, aa, dGlyph);

      // Blend crisp cyan-white gradient onto glyph
      const gT = clamp((0.5 - y) * 0.85);
      const gr = 120 + gT * 135;
      const gg = 225 + gT * 30;
      const gb = 255;

      r = r * (1 - glyphMask) + gr * glyphMask;
      g = g * (1 - glyphMask) + gg * glyphMask;
      b = b * (1 - glyphMask) + gb * glyphMask;

      const idx = (py * size + px) * 4;
      rgba[idx] = Math.round(clamp(r / 255) * 255);
      rgba[idx + 1] = Math.round(clamp(g / 255) * 255);
      rgba[idx + 2] = Math.round(clamp(b / 255) * 255);
      rgba[idx + 3] = Math.round(clamp(bgAlpha) * 255);
    }
  }

  return encodePng(size, size, rgba);
}

fs.mkdirSync(OUT_DIR, { recursive: true });
for (const size of [16, 32, 48, 128]) {
  const png = renderIcon(size);
  fs.writeFileSync(path.join(OUT_DIR, `icon-${size}.png`), png);
}

// Also generate clean SVG logo for the Antigravity plugin package
fs.mkdirSync(PLUGIN_ASSETS, { recursive: true });
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="128" height="128">
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#131936"/>
      <stop offset="100%" stop-color="#2a245c"/>
    </linearGradient>
    <linearGradient id="wing" x1="0%" y1="100%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#38bdf8"/>
      <stop offset="100%" stop-color="#e0f2fe"/>
    </linearGradient>
  </defs>
  <rect x="10" y="10" width="108" height="108" rx="28" fill="url(#bg)" stroke="#38bdf8" stroke-opacity="0.35" stroke-width="2.5"/>
  <path d="M40 38 L65 64 L40 90 M63 38 L88 64 L63 90" fill="none" stroke="url(#wing)" stroke-width="12" stroke-linecap="round" stroke-linejoin="round"/>
</svg>
`;
fs.writeFileSync(path.join(PLUGIN_ASSETS, 'logo.svg'), svg);
console.log('Generated extension PNG icons (16, 32, 48, 128) and plugin SVG logo.');

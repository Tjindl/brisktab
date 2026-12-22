import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeGif, lzwEncode } from '../extension/shared/gif-encoder.js';

// Independent reference GIF LZW decoder (spec-style, decoder-side code widening).
function lzwDecode(bytes, minCodeSize, pixelCount) {
  const clear = 1 << minCodeSize;
  const eoi = clear + 1;
  let codeSize = minCodeSize + 1;
  let dict = [];
  const reset = () => {
    dict = [];
    for (let i = 0; i < clear; i++) dict[i] = [i];
    dict[clear] = [];
    dict[eoi] = [];
    codeSize = minCodeSize + 1;
  };
  reset();
  const out = [];
  let bitPos = 0;
  const read = () => {
    let code = 0;
    for (let i = 0; i < codeSize; i++, bitPos++) {
      if (bytes[bitPos >> 3] & (1 << (bitPos & 7))) code |= 1 << i;
    }
    return code;
  };
  let prev = null;
  while (bitPos < bytes.length * 8) {
    const code = read();
    if (code === clear) {
      reset();
      prev = null;
      continue;
    }
    if (code === eoi) break;
    let entry;
    if (code < dict.length) entry = dict[code];
    else if (prev && code === dict.length) entry = [...prev, prev[0]];
    else throw new Error(`bad code ${code} (dict ${dict.length})`);
    out.push(...entry);
    if (prev) {
      dict.push([...prev, entry[0]]);
      if (dict.length === 1 << codeSize && codeSize < 12) codeSize++;
    }
    prev = entry;
  }
  assert.equal(out.length, pixelCount);
  return out;
}

function parseGif(buf) {
  assert.equal(Buffer.from(buf.subarray(0, 6)).toString('latin1'), 'GIF89a');
  const width = buf[6] | (buf[7] << 8);
  const height = buf[8] | (buf[9] << 8);
  const palette = buf.subarray(13, 13 + 768);
  let p = 13 + 768;
  const frames = [];
  let delays = [];
  while (buf[p] !== 0x3b) {
    if (buf[p] === 0x21) {
      if (buf[p + 1] === 0xf9) delays.push((buf[p + 4] | (buf[p + 5] << 8)) * 10);
      p += 2;
      while (buf[p] !== 0) p += buf[p] + 1;
      p++;
    } else if (buf[p] === 0x2c) {
      p += 10;
      const minCode = buf[p++];
      const data = [];
      while (buf[p] !== 0) {
        data.push(...buf.subarray(p + 1, p + 1 + buf[p]));
        p += buf[p] + 1;
      }
      p++;
      frames.push(lzwDecode(Uint8Array.from(data), minCode, width * height));
    } else {
      throw new Error(`unexpected block 0x${buf[p].toString(16)} at ${p}`);
    }
  }
  return { width, height, palette, frames, delays };
}

function makeFrame(width, height, fn) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = fn(x, y);
      const i = (y * width + x) * 4;
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
      data[i + 3] = 255;
    }
  }
  return { width, height, data };
}

test('lzwEncode round-trips long, repetitive and dictionary-overflowing streams', () => {
  const cases = [
    [7],
    Array.from({ length: 5000 }, () => 3),
    (() => {
      // LCG noise: almost every pair is new, so the 4096-entry dictionary fills and resets.
      let seed = 12345;
      return Array.from({ length: 30000 }, () => (seed = (seed * 1103515245 + 12345) >>> 0) >>> 24);
    })(),
  ];
  for (const input of cases) {
    const enc = lzwEncode(Uint8Array.from(input), 8);
    assert.deepEqual(lzwDecode(enc, 8, input.length), input);
  }
});

test('encodeGif produces a valid multi-frame GIF whose pixels map back to the source colors', () => {
  const w = 64;
  const h = 40;
  const red = makeFrame(w, h, () => [250, 10, 10]);
  const split = makeFrame(w, h, (x) => (x < w / 2 ? [10, 10, 250] : [255, 255, 255]));
  const gif = encodeGif([red, split], { delayMs: [500, 1200] });
  const parsed = parseGif(gif);

  assert.equal(parsed.width, w);
  assert.equal(parsed.height, h);
  assert.equal(parsed.frames.length, 2);
  assert.deepEqual(parsed.delays, [500, 1200]);

  const color = (idx) => [...parsed.palette.subarray(idx * 3, idx * 3 + 3)];
  const close = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 8);
  assert.ok(close(color(parsed.frames[0][0]), [250, 10, 10]));
  assert.ok(close(color(parsed.frames[1][0]), [10, 10, 250]));
  assert.ok(close(color(parsed.frames[1][w - 1]), [255, 255, 255]));
});

/**
 * Minimal animated GIF89a encoder (zero dependencies, runs in the MV3 service worker and Node).
 *
 * Palette: one global 256-color table built by popularity over a 15-bit (5:5:5) color histogram
 * of all frames. Screenshots are mostly flat UI colors, so popularity beats median-cut here and
 * is far cheaper. Pixels map to their nearest palette entry through a 32K-entry cache.
 */

function buildPalette(frames) {
  const counts = new Uint32Array(32768);
  for (const { data } of frames) {
    // Sample every 2nd pixel: plenty for a histogram, half the work.
    for (let i = 0; i < data.length; i += 8) {
      counts[((data[i] >> 3) << 10) | ((data[i + 1] >> 3) << 5) | (data[i + 2] >> 3)]++;
    }
  }
  const keys = [];
  for (let k = 0; k < 32768; k++) if (counts[k]) keys.push(k);
  keys.sort((a, b) => counts[b] - counts[a]);
  const top = keys.slice(0, 256);
  const palette = new Uint8Array(256 * 3);
  top.forEach((k, i) => {
    palette[i * 3] = ((k >> 10) & 31) * 8 + 4;
    palette[i * 3 + 1] = ((k >> 5) & 31) * 8 + 4;
    palette[i * 3 + 2] = (k & 31) * 8 + 4;
  });
  return { palette, size: Math.max(2, top.length) };
}

function indexFrame(data, palette, size, cache) {
  const out = new Uint8Array(data.length / 4);
  for (let p = 0, i = 0; i < data.length; i += 4, p++) {
    const key = ((data[i] >> 3) << 10) | ((data[i + 1] >> 3) << 5) | (data[i + 2] >> 3);
    let idx = cache[key];
    if (idx === 255 && cache.resolved[key] === 0) {
      let best = 0;
      let bestD = Infinity;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      for (let c = 0; c < size; c++) {
        const dr = r - palette[c * 3];
        const dg = g - palette[c * 3 + 1];
        const db = b - palette[c * 3 + 2];
        const d = dr * dr * 2 + dg * dg * 4 + db * db * 3;
        if (d < bestD) {
          bestD = d;
          best = c;
        }
      }
      cache[key] = best;
      cache.resolved[key] = 1;
      idx = best;
    }
    out[p] = idx;
  }
  return out;
}

/** GIF LZW: variable code width from minCodeSize+1 up to 12 bits, emitted LSB-first. */
export function lzwEncode(indices, minCodeSize) {
  const clear = 1 << minCodeSize;
  const eoi = clear + 1;
  const bytes = [];
  let cur = 0;
  let curBits = 0;
  let codeSize = minCodeSize + 1;
  const emit = (code) => {
    cur |= code << curBits;
    curBits += codeSize;
    while (curBits >= 8) {
      bytes.push(cur & 0xff);
      cur >>>= 8;
      curBits -= 8;
    }
  };

  let dict = new Map();
  let next = eoi + 1;
  emit(clear);
  let prefix = indices[0];
  for (let i = 1; i < indices.length; i++) {
    const k = indices[i];
    const key = (prefix << 8) | k;
    const hit = dict.get(key);
    if (hit !== undefined) {
      prefix = hit;
      continue;
    }
    emit(prefix);
    if (next < 4096) {
      dict.set(key, next++);
      // Widen after the code that needs the extra bit has been assigned.
      if (next > 1 << codeSize && codeSize < 12) codeSize++;
    } else {
      emit(clear);
      dict = new Map();
      next = eoi + 1;
      codeSize = minCodeSize + 1;
    }
    prefix = k;
  }
  emit(prefix);
  emit(eoi);
  if (curBits > 0) bytes.push(cur & 0xff);
  return Uint8Array.from(bytes);
}

/**
 * @param {{width:number,height:number,data:Uint8ClampedArray|Uint8Array}[]} frames RGBA frames, same size
 * @param {{delayMs?:number|number[], loop?:boolean}} opts
 * @returns {Uint8Array}
 */
export function encodeGif(frames, { delayMs = 800, loop = true } = {}) {
  if (!frames.length) throw new Error('encodeGif: no frames');
  const { width, height } = frames[0];
  const { palette, size } = buildPalette(frames);
  const cache = new Uint8Array(32768).fill(255);
  cache.resolved = new Uint8Array(32768);

  const out = [];
  const push = (...b) => out.push(...b);
  const u16 = (n) => push(n & 0xff, (n >> 8) & 0xff);
  const pushBytes = (arr) => {
    for (let i = 0; i < arr.length; i++) out.push(arr[i]);
  };

  pushBytes([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]); // GIF89a
  u16(width);
  u16(height);
  push(0xf7, 0, 0); // global color table, 8 bits/channel, 256 entries
  pushBytes(palette);

  if (loop) {
    pushBytes([0x21, 0xff, 0x0b, ...'NETSCAPE2.0'.split('').map((c) => c.charCodeAt(0)), 0x03, 0x01, 0, 0, 0]);
  }

  frames.forEach((frame, fi) => {
    const delay = Array.isArray(delayMs) ? delayMs[fi] ?? 800 : delayMs;
    push(0x21, 0xf9, 0x04, 0x00);
    u16(Math.max(2, Math.round(delay / 10)));
    push(0, 0);

    push(0x2c);
    u16(0);
    u16(0);
    u16(width);
    u16(height);
    push(0);

    const indices = indexFrame(frame.data, palette, size, cache);
    const minCodeSize = 8;
    push(minCodeSize);
    const lzw = lzwEncode(indices, minCodeSize);
    for (let i = 0; i < lzw.length; i += 255) {
      const chunk = lzw.subarray(i, i + 255);
      push(chunk.length);
      pushBytes(chunk);
    }
    push(0);
  });

  push(0x3b);
  return Uint8Array.from(out);
}

import { encodeGif } from '../shared/gif-encoder.js';

// Chrome's MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND quota is a window, not a spacing: the first
// capture opens a 1 s window that allows 2 captures, and a third inside it is rejected at once
// (measured on Chrome 153). Pacing to that lets the 2nd capture in a window go without waiting.
const CAPTURES_PER_WINDOW = 2;
const CAPTURE_WINDOW_MS = 1000;
const CAPTURE_WINDOW_MARGIN_MS = 30; // Chrome starts its window a little after we call
const QUOTA_ERROR = /MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND/;
// captureVisibleTab needs a frame, and a covered or minimized window doesn't produce any.
const NO_FRAME_ERROR = /image readback failed/;
// A page loaded in a minimized window is never drawn, and DevTools then waits for a frame forever.
const DEBUGGER_CAPTURE_TIMEOUT_MS = 5000;
const SCREENSHOT_CACHE_SIZE = 10;
const MAX_GIF_FRAMES = 80;

export function bytesToBase64(bytes) {
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

export function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export class MediaManager {
  constructor({ cdp } = {}) {
    this.cdp = cdp;
    this._captureChain = Promise.resolve();
    this._windowStart = -Infinity;
    this._windowCount = 0;
    this._shotSeq = 0;
    this.screenshots = new Map(); // id -> { blob, mimeType, width, height }
    this.gif = { recording: false, tabId: null, frames: [], maxWidth: 800, startedAt: 0 };
  }

  /** Serialized captureVisibleTab, paced to Chrome's quota window. Returns a Blob of the visible tab. */
  captureRaw(windowId, { format = 'jpeg', quality = 80 } = {}) {
    const run = async () => {
      for (let attempt = 0; ; attempt++) {
        const now = Date.now();
        const windowEnd = this._windowStart + CAPTURE_WINDOW_MS + CAPTURE_WINDOW_MARGIN_MS;
        if (now >= windowEnd) {
          this._windowStart = now;
          this._windowCount = 0;
        } else if (this._windowCount >= CAPTURES_PER_WINDOW) {
          await new Promise((r) => setTimeout(r, windowEnd - now));
          continue;
        }
        this._windowCount++;
        try {
          const dataUrl = await chrome.tabs.captureVisibleTab(windowId, {
            format,
            quality: format === 'jpeg' ? quality : undefined,
          });
          return await (await fetch(dataUrl)).blob();
        } catch (err) {
          // Chrome's window can run a little ahead of ours: treat it as full and wait it out.
          if (!QUOTA_ERROR.test(err?.message || '') || attempt >= 3) throw err;
          this._windowCount = CAPTURES_PER_WINDOW;
        }
      }
    };
    const p = this._captureChain.then(run, run);
    this._captureChain = p.catch(() => {});
    return p;
  }

  /**
   * Capture the viewport, scaled so 1 image pixel == 1 CSS pixel (click coordinates then map 1:1),
   * or crop a CSS-pixel region at full device resolution (zoom).
   */
  async screenshot(tab, { format = 'jpeg', quality = 75, viewport, region } = {}) {
    const mimeType = format === 'png' ? 'image/png' : 'image/jpeg';
    let raw;
    if (this.cdp && (this.cdp.attachedTabs.has(tab.id) || viewport?.hidden)) {
      // Attached for trusted input: focus emulation then has the page claim to be visible, and in
      // a window Chrome isn't drawing captureVisibleTab waits forever instead of failing.
      // Hidden (its window covered or minimized): captureVisibleTab returns the last frame Chrome
      // drew, without an error, though the page may have changed since. DevTools draws a new one.
      raw = await this.captureViaDebugger(tab.id, { format, quality });
    } else {
      try {
        raw = await this.captureRaw(tab.windowId, { format, quality });
      } catch (err) {
        if (!this.cdp || !NO_FRAME_ERROR.test(err?.message || '')) throw err;
        raw = await this.captureViaDebugger(tab.id, { format, quality });
      }
    }
    const cssW = viewport?.width || tab.width || 0;
    const cssH = viewport?.height || tab.height || 0;

    let blob = raw;
    let outW;
    let outH;
    let scale = 1;
    const bmp = await createImageBitmap(raw);
    try {
      const ratio = cssW ? bmp.width / cssW : 1;
      if (region) {
        const [x0, y0, x1, y1] = region.map(Number);
        if (!(x1 > x0 && y1 > y0)) throw new Error('region must be [x0, y0, x1, y1] with x1 > x0 and y1 > y0');
        const sx = Math.max(0, Math.round(x0 * ratio));
        const sy = Math.max(0, Math.round(y0 * ratio));
        const sw = Math.min(bmp.width - sx, Math.round((x1 - x0) * ratio));
        const sh = Math.min(bmp.height - sy, Math.round((y1 - y0) * ratio));
        const canvas = new OffscreenCanvas(sw, sh);
        canvas.getContext('2d').drawImage(bmp, sx, sy, sw, sh, 0, 0, sw, sh);
        blob = await canvas.convertToBlob({ type: mimeType, quality: quality / 100 });
        outW = sw;
        outH = sh;
        scale = ratio;
      } else if (cssW && ratio > 1.05) {
        outW = Math.round(bmp.width / ratio);
        outH = Math.round(bmp.height / ratio);
        const canvas = new OffscreenCanvas(outW, outH);
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(bmp, 0, 0, outW, outH);
        blob = await canvas.convertToBlob({ type: mimeType, quality: quality / 100 });
      } else {
        outW = bmp.width;
        outH = bmp.height;
      }
    } finally {
      bmp.close();
    }

    const id = `ss_${++this._shotSeq}`;
    this.screenshots.set(id, { blob, mimeType, width: outW, height: outH });
    while (this.screenshots.size > SCREENSHOT_CACHE_SIZE) {
      this.screenshots.delete(this.screenshots.keys().next().value);
    }

    const bytes = new Uint8Array(await blob.arrayBuffer());
    return {
      screenshotId: id,
      mimeType,
      imageBase64: bytesToBase64(bytes),
      bytes: bytes.length,
      width: outW,
      height: outH,
      zoom: region ? Number(scale.toFixed(2)) : undefined,
      region: region || undefined,
    };
  }

  /**
   * For a window Chrome isn't drawing: DevTools renders a frame on request. This attaches the
   * debugger, so Chrome's debugging bar shows until it auto-detaches; failing was the alternative.
   */
  async captureViaDebugger(tabId, { format, quality }) {
    this.cdp.hold(tabId);
    try {
      const capture = this.cdp.sendCommand(tabId, 'Page.captureScreenshot', {
        format,
        ...(format === 'jpeg' ? { quality } : {}),
      });
      let timer;
      const { data } = await Promise.race([
        capture,
        new Promise((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new Error(
                  "Chrome isn't drawing this window (it is minimized, or the screen is off), so there is no image to capture. Restore the window, or read the page with read_page or extract_text."
                )
              ),
            DEBUGGER_CAPTURE_TIMEOUT_MS
          );
        }),
      ]).finally(() => clearTimeout(timer));
      return new Blob([base64ToBytes(data)], { type: format === 'png' ? 'image/png' : 'image/jpeg' });
    } finally {
      this.cdp.touch(tabId);
    }
  }

  async screenshotAsFile(id, filename) {
    const shot = this.screenshots.get(id);
    if (!shot) {
      throw new Error(`Screenshot "${id}" not found (only the last ${SCREENSHOT_CACHE_SIZE} are kept). Take a new screenshot.`);
    }
    const ext = shot.mimeType === 'image/png' ? 'png' : 'jpg';
    const bytes = new Uint8Array(await shot.blob.arrayBuffer());
    return { name: filename || `${id}.${ext}`, type: shot.mimeType, base64: bytesToBase64(bytes) };
  }

  // ---------------------------------------------------------------- GIF recording

  gifStart(tab, { maxWidth = 800 } = {}) {
    this.gif = { recording: true, tabId: tab.id, frames: [], maxWidth: Math.max(240, Math.min(1600, maxWidth)), startedAt: Date.now() };
    return this.gifCaptureFrame(tab, null).then(() => this.gifStatus());
  }

  gifStop() {
    this.gif.recording = false;
    return this.gifStatus();
  }

  gifClear() {
    this.gif = { recording: false, tabId: null, frames: [], maxWidth: 800, startedAt: 0 };
    return this.gifStatus();
  }

  gifStatus() {
    return { recording: this.gif.recording, tabId: this.gif.tabId, frames: this.gif.frames.length };
  }

  /** Capture one frame if recording this tab and it is visible. marker = {x,y,label} in CSS px. */
  async gifCaptureFrame(tab, marker) {
    const g = this.gif;
    if (!g.recording || tab.id !== g.tabId || !tab.active || g.frames.length >= MAX_GIF_FRAMES) return;
    try {
      const raw = await this.captureRaw(tab.windowId, { format: 'jpeg', quality: 80 });
      const bmp = await createImageBitmap(raw);
      const cssW = tab.width || bmp.width;
      const scale = Math.min(1, g.maxWidth / bmp.width);
      const w = Math.round(bmp.width * scale);
      const h = Math.round(bmp.height * scale);
      const canvas = new OffscreenCanvas(w, h);
      canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
      bmp.close();
      const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
      // Markers are CSS px; frame px = CSS px * (device px per CSS px) * scale.
      const k = (w / cssW) || 1;
      g.frames.push({
        blob,
        w,
        h,
        ts: Date.now(),
        marker: marker ? { x: marker.x * k, y: marker.y * k, label: marker.label || '' } : null,
      });
    } catch {
      // tab hidden/closed mid-capture: skip the frame
    }
  }

  async gifExport() {
    const frames = this.gif.frames;
    if (!frames.length) throw new Error('No frames recorded. Call record_gif with action "start" first, then act on the tab.');
    const { w, h } = frames[0];
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const rgba = [];
    for (const f of frames) {
      const bmp = await createImageBitmap(f.blob);
      ctx.drawImage(bmp, 0, 0, w, h);
      bmp.close();
      if (f.marker) drawMarker(ctx, f.marker, w / f.w);
      rgba.push({ width: w, height: h, data: ctx.getImageData(0, 0, w, h).data });
    }
    const delays = frames.map((f, i) => (i < frames.length - 1 ? clamp(frames[i + 1].ts - f.ts, 400, 2000) : 1800));
    const gif = encodeGif(rgba, { delayMs: delays });
    return { frames: frames.length, width: w, height: h, bytes: gif.length, gifBase64: bytesToBase64(gif) };
  }
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function drawMarker(ctx, { x, y, label }, k) {
  x *= k;
  y *= k;
  ctx.save();
  ctx.lineWidth = 3;
  ctx.strokeStyle = '#ff4d4f';
  ctx.fillStyle = 'rgba(255, 77, 79, 0.25)';
  ctx.beginPath();
  ctx.arc(x, y, 14, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  if (label) {
    ctx.font = '600 13px system-ui, sans-serif';
    const tw = ctx.measureText(label).width;
    const bx = Math.min(Math.max(4, x + 18), ctx.canvas.width - tw - 14);
    const by = Math.max(4, y - 30);
    ctx.fillStyle = 'rgba(17, 17, 17, 0.85)';
    ctx.fillRect(bx, by, tw + 10, 20);
    ctx.fillStyle = '#fff';
    ctx.fillText(label, bx + 5, by + 15);
  }
  ctx.restore();
}

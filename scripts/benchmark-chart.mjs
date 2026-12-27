#!/usr/bin/env node
/**
 * Benchmark charts from bench/results/tool-bench.json, the one source for every published number:
 *   - imported by build-site.mjs for site/benchmarks.html and the landing page summary,
 *   - run directly ([--results file]) to write site/assets/benchmark-{light,dark}.svg (the README shows these) and
 *     store/screenshot-4-benchmark.png (1280x800, for the Chrome Web Store).
 * Zero dependencies; the PNG is rendered by the same Chromium as the browser tests.
 *
 * Form: one row per operation, every tool on a shared log axis, because the times span 1 ms to
 * several seconds. Brisktab is the accent; the other tools are one gray told apart by shape.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const RESULTS = path.join(root, 'bench', 'results', 'tool-bench.json');

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Operations every tool runs, in the order an agent meets them. "Read all of a 2,000-row page"
// compares outputs that all hold every row: Brisktab's extract_text, the others' full snapshot.
const TIME_ROWS = [
  ['navigate', 'Open a page'],
  ['navRead', 'Open a page, then read it at once'],
  ['snapshot', 'Read the page'],
  [{ brisktab: 'readAll', other: 'snapshotBig' }, 'Read all of a 2,000-row page'],
  ['click', 'Click a button'],
  ['clickNet', 'Click a button that saves'],
  ['type', 'Type into a text field'],
  ['trustedType', 'Type into a rich editor'],
  ['form', 'Fill a 4-field form and submit'],
  ['drag', 'Drag and drop'],
  ['screenshot', 'Take a screenshot'],
  ['evaluate', 'Run JavaScript'],
];
const SIZE_ROWS = [
  ['snapshot', 'Read the page'],
  [{ brisktab: 'readAll', other: 'snapshotBig' }, 'Read all of a 2,000-row page'],
  ['screenshot', 'Take a screenshot'],
];
const SHORT = { brisktab: 'Brisktab', devtools: 'Chrome DevTools MCP', playwright: 'Playwright MCP' };
const MARK = { brisktab: 'circle', devtools: 'square', playwright: 'triangle' };

const opFor = (spec, id) => (typeof spec === 'string' ? spec : id === 'brisktab' ? spec.brisktab : spec.other);

/** The published view of a results file: rows, headline figures, and what was measured. */
export function benchmarkView(tb = JSON.parse(fs.readFileSync(RESULTS, 'utf8'))) {
  const ids = ['brisktab', 'devtools', 'playwright'].filter((id) => tb.backends[id]?.ops);
  const others = ids.filter((id) => id !== 'brisktab');
  const build = (specs, field) =>
    specs
      .map(([spec, label]) => {
        const values = {};
        for (const id of ids) {
          const o = tb.backends[id].ops[opFor(spec, id)];
          if (o) values[id] = { value: o[field], success: o.success, n: o.n, calls: o.calls };
        }
        return { label, values };
      })
      .filter((r) => ids.every((id) => r.values[id]));
  const time = build(TIME_ROWS, 'median');
  const size = build(SIZE_ROWS, 'bytes');
  const bestOther = (r) => Math.min(...others.map((id) => r.values[id].value));
  for (const r of [...time, ...size]) r.ratio = bestOther(r) / r.values.brisktab.value;

  // Geometric mean: the average of ratios that doesn't let one 40x row outweigh the rest.
  const geo = (id) => Math.exp(time.reduce((s, r) => s + Math.log(r.values[id].value / r.values.brisktab.value), 0) / time.length);
  const verified = Object.fromEntries(
    ids.map((id) => {
      const ops = Object.values(tb.backends[id].ops);
      return [id, { ok: Math.round(ops.reduce((s, o) => s + o.success * o.n, 0)), of: ops.reduce((s, o) => s + o.n, 0) }];
    })
  );
  const bigPage = size.find((r) => r.label.startsWith('Read all'));
  const m = tb.machine;
  const browser = tb.backends.brisktab?.browser?.replace('HeadlessChrome', 'Chrome').replace(/^Chrome\//, 'Chrome for Testing ');
  return {
    machine: m ? `${m.cpu}, ${m.cores} cores, ${m.memGB} GB, ${m.os}${browser ? `, ${browser}` : ''}` : '',
    date: tb.startedAt.slice(0, 10),
    reps: tb.reps,
    thinkMs: tb.thinkMs,
    ids,
    others,
    labels: Object.fromEntries(ids.map((id) => [id, tb.backends[id].label])),
    time,
    size,
    fastest: time.filter((r) => r.ratio > 1).length,
    geomean: Object.fromEntries(others.map((id) => [id, geo(id)])),
    lessText: bigPage ? Math.min(...others.map((id) => bigPage.values[id].value)) / bigPage.values.brisktab.value : null,
    verified,
  };
}

// ---------------------------------------------------------------- formatting

export const fmtMs = (ms) => (ms < 1 ? '<1 ms' : ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)} s`);
export const fmtBytes = (b) => (b < 1000 ? `${Math.round(b)} B` : b < 1e6 ? `${Math.round(b / 1000)} KB` : `${(b / 1e6).toFixed(1)} MB`);
export const fmtX = (x) => (x >= 10 ? `${Math.round(x)}×` : `${x.toFixed(1)}×`);
function ratioText(r, kind) {
  if (r.ratio >= 1.05) return kind === 'time' ? `${fmtX(r.ratio)} faster` : `${fmtX(r.ratio)} less`;
  if (r.ratio > 1 / 1.05) return 'about the same';
  return kind === 'time' ? `${fmtX(1 / r.ratio)} slower` : `${fmtX(1 / r.ratio)} more`;
}

// ---------------------------------------------------------------- SVG

export const PALETTES = {
  // Validated with the dataviz palette checks: accent vs gray pass CVD, normal-vision and 3:1.
  light: { surface: '#fcfcfe', ink: '#141a3a', muted: '#545a72', rule: '#e2e4ee', accent: '#3b3be6', other: '#80869e' },
  dark: { surface: '#0f1226', ink: '#eceefa', muted: '#a3a8c3', rule: '#272c4a', accent: '#8f8cff', other: '#6f7591' },
  // Inline on the site: the page's own light/dark variables.
  css: { surface: 'var(--paper)', ink: 'var(--ink)', muted: 'var(--muted)', rule: 'var(--rule)', accent: 'var(--signal)', other: 'var(--bm-other)' },
};
const FONT = 'system-ui, -apple-system, Segoe UI, Roboto, Helvetica Neue, Arial, sans-serif';

function marker(id, x, y, c) {
  const ring = `stroke:${c.surface};stroke-width:2`;
  if (MARK[id] === 'circle') return `<circle cx="${x}" cy="${y}" r="6" style="fill:${c.accent};${ring}"/>`;
  if (MARK[id] === 'square') return `<rect x="${x - 5}" y="${y - 5}" width="10" height="10" rx="1.5" style="fill:${c.other};${ring}"/>`;
  return `<path d="M${x} ${y - 6.5}L${x + 6.5} ${y + 5}H${x - 6.5}Z" style="fill:${c.other};${ring};stroke-linejoin:round"/>`;
}

/**
 * One chart. kind 'time' (ms) or 'size' (bytes). Returns a standalone <svg>; with palette 'css'
 * it takes the page's colors and is meant to be inlined.
 */
export function chartSvg(view, { kind = 'time', palette = 'light', width = 920, title = true, rowH = 38 } = {}) {
  const c = PALETTES[palette];
  const rows = view[kind];
  const fmt = kind === 'time' ? fmtMs : fmtBytes;
  const ticks = kind === 'time' ? [1, 10, 100, 1000, 10000] : [100, 1000, 10000, 100000, 1000000];
  const lo = Math.log10(ticks[0]);
  const hi = Math.log10(ticks.at(-1));
  const labelW = 250;
  const valueW = 78;
  const ratioW = 118;
  const x0 = labelW + 14;
  const x1 = width - valueW - ratioW - 16;
  const xOf = (v) => x0 + ((Math.log10(Math.max(v, ticks[0])) - lo) / (hi - lo)) * (x1 - x0);
  const head = title ? 86 : 50;
  const height = head + rows.length * rowH + 14;
  const text = (x, y, s, { size = 14, fill = c.ink, weight = 400, anchor = 'start' } = {}) =>
    `<text x="${x}" y="${y}" style="fill:${fill};font-size:${size}px;font-weight:${weight}" text-anchor="${anchor}">${esc(s)}</text>`;

  const out = [];
  if (title) {
    out.push(text(0, 22, kind === 'time' ? 'Median time per operation' : 'Text returned to the agent', { size: 17, weight: 650 }));
    out.push(text(0, 44, kind === 'time' ? 'Lower is faster. Log scale: each gridline is 10 times the last.' : 'Lower costs fewer tokens. Log scale: each gridline is 10 times the last.', { size: 13, fill: c.muted }));
  }
  // Legend, right-aligned on the title line.
  let lx = width;
  const legend = [];
  for (const id of [...view.ids].reverse()) {
    const name = SHORT[id];
    const w = name.length * 7.4 + 22;
    lx -= w + 14;
    legend.push(marker(id, lx + 7, (title ? 22 : 14) - 5, c), text(lx + 18, title ? 22 : 14, name, { size: 13, fill: c.muted }));
  }
  out.push(...legend);
  // Axis: gridlines and tick labels above the rows.
  const axisY = head - 12;
  for (const t of ticks) {
    const x = xOf(t);
    out.push(`<line x1="${x}" y1="${head - 4}" x2="${x}" y2="${height - 10}" style="stroke:${c.rule};stroke-width:1"/>`);
    out.push(text(x, axisY, fmt(t).replace('.0 ', ' '), { size: 12, fill: c.muted, anchor: 'middle' }));
  }
  out.push(text(width - ratioW - 8, axisY, 'Brisktab', { size: 12, fill: c.muted, anchor: 'end' }));
  out.push(text(width, axisY, kind === 'time' ? 'vs. fastest other' : 'vs. smallest other', { size: 12, fill: c.muted, anchor: 'end' }));

  rows.forEach((r, i) => {
    const y = head + i * rowH + rowH / 2;
    const xs = view.ids.map((id) => xOf(r.values[id].value));
    const tip = `${r.label}: ${view.ids.map((id) => `${SHORT[id]} ${fmt(r.values[id].value)}`).join(', ')}`;
    out.push(`<g><title>${esc(tip)}</title>`);
    out.push(`<rect x="0" y="${y - rowH / 2}" width="${width}" height="${rowH}" style="fill:transparent"/>`);
    out.push(text(0, y + 5, r.label));
    out.push(`<line x1="${Math.min(...xs)}" y1="${y}" x2="${Math.max(...xs)}" y2="${y}" style="stroke:${c.rule};stroke-width:2;stroke-linecap:round"/>`);
    // Competitors first so Brisktab's mark sits on top where they overlap.
    for (const id of [...view.others, 'brisktab']) out.push(marker(id, xOf(r.values[id].value), y, c));
    out.push(text(width - ratioW - 8, y + 5, fmt(r.values.brisktab.value), { weight: 650, anchor: 'end' }));
    const faster = r.ratio >= 1.05;
    out.push(text(width, y + 5, ratioText(r, kind), { fill: faster ? c.ink : c.muted, weight: faster ? 600 : 400, anchor: 'end' }));
    out.push('</g>');
  });

  const label = kind === 'time' ? 'Median time per operation for Brisktab, Chrome DevTools MCP and Playwright MCP' : 'Bytes each tool returns to the agent';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${esc(label)}" style="font-family:${palette === 'css' ? 'var(--sans)' : FONT}">${palette === 'css' ? '' : `<rect width="100%" height="100%" style="fill:${c.surface}"/>`}${out.join('')}</svg>`;
}

/** A standalone SVG with margins, for the README. */
export function standaloneSvg(view, palette) {
  const c = PALETTES[palette];
  const a = chartSvg(view, { kind: 'time', palette, width: 920 });
  const b = chartSvg(view, { kind: 'size', palette, width: 920 });
  const ha = Number(a.match(/height="(\d+)"/)[1]);
  const hb = Number(b.match(/height="(\d+)"/)[1]);
  const pad = 28;
  const foot = [
    `${view.labels.brisktab}, ${view.labels.devtools}, ${view.labels.playwright}. Medians of ${view.reps} verified runs; for the other tools, their best run.`,
    `${view.date}${view.machine ? `, ${view.machine}` : ''}. Method and data: bench/ in the Brisktab repository.`,
  ];
  const H = pad + ha + 30 + hb + 62;
  const inner = (svg, y) => svg.replace('<svg ', `<svg x="${pad}" y="${y}" `);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${920 + pad * 2} ${H}" width="${920 + pad * 2}" height="${H}" role="img" aria-label="Brisktab benchmark: time and response size against Chrome DevTools MCP and Playwright MCP" style="font-family:${FONT}"><rect width="100%" height="100%" rx="14" style="fill:${c.surface}"/>${inner(a, pad)}${inner(b, pad + ha + 30)}${foot.map((t, i) => `<text x="${pad}" y="${H - 38 + i * 18}" style="fill:${c.muted};font-size:12px">${esc(t)}</text>`).join('')}</svg>`;
}

// ---------------------------------------------------------------- HTML for the site

export function statsHtml(view, { compact = false } = {}) {
  const v = view.verified.brisktab;
  const tiles = [
    [`${view.fastest} of ${view.time.length}`, 'operations where Brisktab is the fastest of the three'],
    [fmtX(view.geomean.devtools), 'faster than Chrome DevTools MCP, on average across all operations'],
    [fmtX(view.geomean.playwright), 'faster than Playwright MCP, on average across all operations'],
    ...(view.lessText ? [[fmtX(view.lessText), 'less text sent to the model for a 2,000-row page']] : []),
  ];
  return `<dl class="bm-stats${compact ? ' compact' : ''}">${tiles.map(([n, l]) => `<div><dt>${esc(l)}</dt><dd>${esc(n)}</dd></div>`).join('')}</dl>${
    compact ? '' : `<p class="bm-verified">Every timed call was checked against what the page itself recorded. Brisktab: ${v.ok} of ${v.of} did what was asked.</p>`
  }`;
}

/**
 * The landing page's race: one saving click through each tool. Bars share a linear time axis and
 * demo.js replays them in real time; without JavaScript they stand at their final lengths.
 */
export function raceHtml(view) {
  const row = view.time.find((r) => r.label === 'Click a button that saves');
  if (!row) throw new Error('The race row is missing from the benchmark results');
  const longest = Math.max(...view.ids.map((id) => row.values[id].value));
  const lanes = view.ids
    .map((id) => {
      const ms = row.values[id].value;
      return `<li class="lane${id === 'brisktab' ? ' ours' : ''}" data-ms="${ms.toFixed(1)}"><span class="lane-name">${esc(SHORT[id])}</span><span class="lane-track"><span class="lane-bar" style="width:${((ms / longest) * 100).toFixed(2)}%"></span></span><span class="lane-time">${(ms / 1000).toFixed(2)} s</span></li>`;
    })
    .join('');
  return `<div class="race" data-race><div class="race-head"><h3>One click on a Save button, until the agent has its result</h3><button class="btn small" type="button" data-race-start hidden>Run it in real time</button></div><ol>${lanes}</ol><p class="fine">Median of ${view.reps} runs. This is one of ${view.time.length} operations; Brisktab is slower on ${view.time.length - view.fastest} of them, and the <a href="benchmarks.html">benchmark</a> shows every one.</p></div>`;
}

export function tableHtml(view) {
  const head = `<tr><th scope="col">Operation</th>${view.ids.map((id) => `<th scope="col">${esc(view.labels[id])}</th>`).join('')}</tr>`;
  const body = (rows, fmt) =>
    rows
      .map(
        (r) =>
          `<tr><th scope="row">${esc(r.label)}</th>${view.ids
            .map((id) => {
              const x = r.values[id];
              const fail = x.success < 1 ? ` <span class="bm-fail">(${Math.round(x.success * x.n)}/${x.n} correct)</span>` : '';
              return `<td>${esc(fmt(x.value))}${x.calls > 1 ? ` <span class="bm-calls">${x.calls} calls</span>` : ''}${fail}</td>`;
            })
            .join('')}</tr>`
      )
      .join('');
  return `<table class="bm-table"><caption>Median time</caption><thead>${head}</thead><tbody>${body(view.time, fmtMs)}</tbody></table>
<table class="bm-table"><caption>Text returned to the agent</caption><thead>${head}</thead><tbody>${body(view.size, fmtBytes)}</tbody></table>`;
}

export function benchmarkHtml(view) {
  return `${statsHtml(view)}
<figure class="bm-figure">${chartSvg(view, { kind: 'time', palette: 'css' })}</figure>
<figure class="bm-figure">${chartSvg(view, { kind: 'size', palette: 'css' })}</figure>
<details class="bm-details"><summary>Show the numbers as a table</summary>${tableHtml(view)}</details>
<div class="bm-narrow">${tableHtml(view)}</div>`;
}

// ---------------------------------------------------------------- CLI

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const i = process.argv.indexOf('--results');
  const view = benchmarkView(JSON.parse(fs.readFileSync(i > 0 ? process.argv[i + 1] : RESULTS, 'utf8')));
  for (const p of ['light', 'dark']) {
    fs.writeFileSync(path.join(root, 'site', 'assets', `benchmark-${p}.svg`), standaloneSvg(view, p));
  }
  const { findChromium, Cdp } = await import('../tests/browser/harness.mjs');
  const { spawn } = await import('node:child_process');
  const os = await import('node:os');
  const bin = findChromium();
  if (!bin) throw new Error('No Chromium build for the store image (see tests/browser/harness.mjs)');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-chart-'));
  const chrome = spawn(bin, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${tmp}`, '--no-first-run', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const ws = await new Promise((resolve, reject) => {
    let buf = '';
    chrome.stderr.on('data', (d) => {
      const m = (buf += d).match(/DevTools listening on (ws:\S+)/);
      if (m) resolve(m[1]);
    });
    chrome.on('exit', () => reject(new Error('Chromium exited')));
  });
  const cdp = new Cdp(ws);
  try {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }, sessionId);
    const icon = `data:image/png;base64,${fs.readFileSync(path.join(root, 'extension/icons/icon-128.png')).toString('base64')}`;
    const html = storeCardHtml(view, icon);
    await cdp.send('Runtime.evaluate', { expression: `document.open(); document.write(${JSON.stringify(html)}); document.close(); new Promise((r) => setTimeout(r, 300))`, awaitPromise: true }, sessionId);
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
    fs.mkdirSync(path.join(root, 'store'), { recursive: true });
    fs.writeFileSync(path.join(root, 'store', 'screenshot-4-benchmark.png'), Buffer.from(data, 'base64'));
  } finally {
    cdp.close();
    chrome.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('Wrote site/assets/benchmark-light.svg, site/assets/benchmark-dark.svg and store/screenshot-4-benchmark.png');
  process.exit(0);
}

/** The 1280x800 Web Store screenshot: the headline figures beside the time chart. */
function storeCardHtml(view, icon) {
  const c = PALETTES.light;
  const svg = chartSvg(view, { kind: 'time', palette: 'light', width: 820, title: false, rowH: 46 });
  const tile = (n, l) => `<div style="padding:14px 0;border-top:1px solid ${c.rule}"><div style="font-size:44px;font-weight:700;letter-spacing:-0.03em;color:${c.ink}">${esc(n)}</div><div style="font-size:15px;line-height:1.35;color:${c.muted};margin-top:2px">${esc(l)}</div></div>`;
  return `<!doctype html><body style="margin:0;width:1280px;height:800px;background:${c.surface};font-family:${FONT};color:${c.ink};overflow:hidden;box-sizing:border-box;padding:48px 52px;display:flex;gap:44px">
  <div style="width:300px;flex:none;display:flex;flex-direction:column">
    <div style="display:flex;align-items:center;gap:12px"><img src="${icon}" width="36" height="36" style="border-radius:8px"><span style="font-size:26px;font-weight:720;letter-spacing:-0.02em">Brisktab</span></div>
    <div style="font-size:30px;line-height:1.15;font-weight:680;letter-spacing:-0.02em;margin:28px 0 22px">Measured against the other ways to give an agent Chrome</div>
    ${tile(`${view.fastest} of ${view.time.length}`, 'operations where it is the fastest')}
    ${tile(fmtX(view.geomean.devtools), 'faster than Chrome DevTools MCP, on average')}
    ${tile(fmtX(view.geomean.playwright), 'faster than Playwright MCP, on average')}
    <div style="margin-top:auto;font-size:12.5px;line-height:1.45;color:${c.muted}">Medians of ${view.reps} runs per operation, each checked against what the page recorded; for the other tools, their best run. ${esc(view.labels.devtools)}; ${esc(view.labels.playwright)}. Method and data: github.com/Tjindl/brisktab, bench/.</div>
  </div>
  <div style="flex:1;padding-top:6px">
    <div style="font-size:19px;font-weight:650;margin-bottom:4px">Median time per operation</div>
    <div style="font-size:14px;color:${c.muted};margin-bottom:18px">Lower is faster. Log scale.</div>
    ${svg}
  </div></body>`;
}

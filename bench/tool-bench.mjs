#!/usr/bin/env node
/**
 * Tool-level benchmark: the same browser operations through each tool's own MCP server, with no
 * model in the loop. Every timed operation is checked against what the page itself recorded (read
 * over a separate DevTools connection, not through the tool), so "fast but wrong" counts as a failure.
 *
 *   node bench/tool-bench.mjs [--reps 15] [--only brisktab,devtools,playwright] [--think-ms 1000]
 * Writes bench/results/tool-bench.json.
 */
import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BACKENDS, pageEvents } from './backends.mjs';
import { McpClient } from './mcp-client.mjs';
import { startBenchServer } from './server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const arg = (name, def) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : def;
};
const REPS = Number(arg('--reps', 15));
const ONLY = arg('--only', 'brisktab,devtools,playwright').split(',');
// An agent's next call comes at least one model turn after the last; the same pause for every tool.
const THINK_MS = Number(arg('--think-ms', 1000));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TEXT = 'The quick brown fox jumps over 13 lazy dogs';
const FORM = { first: 'Ada', last: 'Example', email: 'ada@example.test', country: 'Germany' };

// Find an element's handle in each tool's snapshot text.
const refIn = {
  brisktab: (snap, role, name) => snap.match(new RegExp(`\\[(e\\d+)\\] ${role} "${name}"`))?.[1],
  devtools: (snap, role, name) => snap.match(new RegExp(`uid=(\\S+) ${role ? role + ' ' : ''}"${name}"`))?.[1],
  playwright: (snap, role, name) => snap.match(new RegExp(`${role} "${name}" \\[ref=([a-z0-9]+)\\]`))?.[1],
};

/**
 * Per-tool adapters. Each operation uses that tool's natural API for the job (what its docs and an
 * agent would use), and returns the list of calls it made so call counts are reported too.
 */
const ADAPTERS = {
  brisktab: {
    async open(c, url) {
      const r = await c.call('tab_create', { url });
      return { tab: JSON.parse(r.text).tabId };
    },
    navigate: (c, x, url) => [c.call('navigate', { tab_id: x.tab, url })],
    snapshot: (c, x) => [c.call('read_page', { tab_id: x.tab, mode: 'interactive' })],
    click: (c, x, s) => [c.call('click', { tab_id: x.tab, ref: refIn.brisktab(s, 'button', 'Increment') })],
    clickByText: (c, x) => [c.call('click', { tab_id: x.tab, target_text: 'Increment' })],
    clickNet: (c, x, s) => [c.call('click', { tab_id: x.tab, ref: refIn.brisktab(s, 'button', 'Save draft') })],
    type: (c, x, s) => [c.call('type_text', { tab_id: x.tab, ref: refIn.brisktab(s, 'textbox', 'Name'), text: TEXT, clear: true })],
    trustedType: (c, x, s) => [c.call('type_text', { tab_id: x.tab, ref: refIn.brisktab(s, 'textbox', 'Note editor'), text: TEXT, trusted: true })],
    form: (c, x, s) => {
      const r = (n) => refIn.brisktab(s, n === 'Country' ? 'combobox' : 'textbox', n);
      return [
        c.call('batch_actions', {
          tab_id: x.tab,
          return_snapshot: 'none',
          actions: [
            { action: 'type', ref: r('First name'), text: FORM.first },
            { action: 'type', ref: r('Last name'), text: FORM.last },
            { action: 'type', ref: r('Email'), text: FORM.email },
            { action: 'select', ref: r('Country'), value: FORM.country },
            { action: 'click', ref: refIn.brisktab(s, 'button', 'Submit form') },
          ],
        }),
      ];
    },
    screenshot: (c, x) => [c.call('screenshot', { tab_id: x.tab })],
    evaluate: (c, x) => [c.call('execute_js', { tab_id: x.tab, code: 'document.title' })],
    drag: (c, x) => [c.call('drag', { tab_id: x.tab, from_text: 'Drag me', to_selector: '#to' })],
  },

  devtools: {
    async open(c, url) {
      const r = await c.call('new_page', { url });
      return { page: Number(r.text.match(/^(\d+): .*\[selected\]/m)[1]) };
    },
    navigate: (c, x, url) => [c.call('navigate_page', { pageId: x.page, type: 'url', url })],
    snapshot: (c, x) => [c.call('take_snapshot', { pageId: x.page })],
    click: (c, x, s) => [c.call('click', { pageId: x.page, uid: refIn.devtools(s, 'button', 'Increment') })],
    clickNet: (c, x, s) => [c.call('click', { pageId: x.page, uid: refIn.devtools(s, 'button', 'Save draft') })],
    type: (c, x, s) => [c.call('fill', { pageId: x.page, uid: refIn.devtools(s, 'textbox', 'Name'), value: TEXT })],
    // type_text types into the focused element, so focus the editor first.
    trustedType: async (c, x, s) => {
      const a = await c.call('click', { pageId: x.page, uid: refIn.devtools(s, 'textbox', 'Note editor') });
      const b = await c.call('type_text', { pageId: x.page, text: TEXT });
      return [a, b];
    },
    form: async (c, x, s) => {
      const u = (role, n) => refIn.devtools(s, role, n);
      const a = await c.call('fill_form', {
        pageId: x.page,
        elements: [
          { uid: u('textbox', 'First name'), value: FORM.first },
          { uid: u('textbox', 'Last name'), value: FORM.last },
          { uid: u('textbox', 'Email'), value: FORM.email },
          { uid: u('combobox', 'Country'), value: FORM.country },
        ],
      });
      const b = await c.call('click', { pageId: x.page, uid: u('button', 'Submit form') });
      return [a, b];
    },
    screenshot: (c, x) => [c.call('take_screenshot', { pageId: x.page })],
    evaluate: (c, x) => [c.call('evaluate_script', { pageId: x.page, function: '() => document.title' })],
    drag: (c, x, s) => [c.call('drag', { pageId: x.page, from_uid: refIn.devtools(s, '', 'Drag me'), to_uid: refIn.devtools(s, '', 'Drop here') })],
  },

  playwright: {
    async open(c, url) {
      await c.call('browser_navigate', { url });
      return {};
    },
    navigate: (c, x, url) => [c.call('browser_navigate', { url })],
    snapshot: (c) => [c.call('browser_snapshot', {})],
    click: (c, x, s) => [c.call('browser_click', { target: refIn.playwright(s, 'button', 'Increment') })],
    clickNet: (c, x, s) => [c.call('browser_click', { target: refIn.playwright(s, 'button', 'Save draft') })],
    type: (c, x, s) => [c.call('browser_type', { target: refIn.playwright(s, 'textbox', 'Name'), text: TEXT })],
    trustedType: (c, x, s) => [c.call('browser_type', { target: refIn.playwright(s, 'textbox', 'Note editor'), text: TEXT })],
    form: async (c, x, s) => {
      const r = (role, n) => refIn.playwright(s, role, n);
      const a = await c.call('browser_fill_form', {
        fields: [
          { name: 'First name', type: 'textbox', target: r('textbox', 'First name'), value: FORM.first },
          { name: 'Last name', type: 'textbox', target: r('textbox', 'Last name'), value: FORM.last },
          { name: 'Email', type: 'textbox', target: r('textbox', 'Email'), value: FORM.email },
          { name: 'Country', type: 'combobox', target: r('combobox', 'Country'), value: FORM.country },
        ],
      });
      const b = await c.call('browser_click', { target: r('button', 'Submit form') });
      return [a, b];
    },
    screenshot: (c) => [c.call('browser_take_screenshot', { scale: 'css' })],
    evaluate: (c) => [c.call('browser_evaluate', { function: '() => document.title' })],
    // Its snapshot merges the draggable chip into its drop zone, so use selectors (the tool accepts them).
    drag: (c) => [c.call('browser_drag', { startTarget: '#chip', endTarget: '#to' })],
  },
};

// What each operation must have done, judged from the page's own reports.
const last = (ev, type) => ev.filter((e) => e.task === 'micro' && e.type === type).at(-1)?.data;
for (const ad of Object.values(ADAPTERS)) {
  ad.snapshotBig = ad.snapshot;
  ad.readAll ??= ad.snapshot; // the others' snapshot already holds every row
}
// Navigate, then read the page straight away, timed as one: a tool that returns from navigate
// early can't hide the rest of its wait in the next (otherwise untimed) call.
for (const ad of Object.values(ADAPTERS)) {
  ad.navRead = async (c, x, url) => {
    const nav = await ad.navigate(c, x, url)[0];
    return [nav, await ad.snapshot(c, x)[0]];
  };
}
// Brisktab's read_page stops at its token budget (and at 1,600 elements); its tool for reading all
// of a page's text is extract_text.
ADAPTERS.brisktab.readAll = (c, x) => [c.call('extract_text', { tab_id: x.tab, max_chars: 1000000 })];

const OPS = [
  { id: 'navigate', takesUrl: true, label: 'Navigate (page load)', fresh: false, check: (r) => !r.isError },
  { id: 'navRead', takesUrl: true, label: 'Navigate, then read the page', fresh: true, noSnapshot: true, check: (r) => /Increment/.test(r.text) },
  { id: 'snapshot', label: 'Read page (accessibility snapshot)', fresh: true, noSnapshot: true, check: (r) => /Increment/.test(r.text) && /Submit form/.test(r.text) },
  { id: 'snapshotBig', label: 'Snapshot a large page, default output (2,000-row table)', fresh: true, noSnapshot: true, page: '/big.html', check: (r) => /Item 0\b/.test(r.text), complete: (r) => /Item 1999\b/.test(r.text) },
  { id: 'readAll', label: 'Read every row of a large page', fresh: true, noSnapshot: true, page: '/big.html', check: (r) => /Item 1999\b/.test(r.text) },
  { id: 'click', label: 'Click a button (ref from snapshot)', fresh: true, check: (r, ev) => last(ev, 'click')?.n === 1 },
  { id: 'clickNet', label: 'Click a button that sends a request (Save)', fresh: true, check: (r, ev) => last(ev, 'save')?.status === 200 },
  { id: 'clickByText', label: 'Click a button by its text (no snapshot)', fresh: true, noSnapshot: true, check: (r, ev) => last(ev, 'click')?.n === 1 },
  { id: 'type', label: 'Type 43 characters into an input', fresh: true, check: (r, ev) => last(ev, 'name')?.value === TEXT },
  { id: 'trustedType', label: 'Type into a real-keyboard-only editor', fresh: true, check: (r, ev) => last(ev, 'ed')?.value === TEXT },
  { id: 'form', label: 'Fill 4 fields and submit', fresh: true, check: (r, ev) => JSON.stringify(last(ev, 'form')) === JSON.stringify(FORM) },
  { id: 'screenshot', label: 'Screenshot (viewport)', fresh: true, check: (r) => r.images > 0 || /\.(png|jpe?g|webp)/i.test(r.text) },
  { id: 'evaluate', label: 'Run JavaScript (document.title)', fresh: true, check: (r) => /Micro benchmark/.test(r.text) },
  { id: 'drag', label: 'HTML5 drag and drop', fresh: true, check: (r, ev) => last(ev, 'drop')?.to === 'to' },
];

const stats = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  return { n: s.length, median: q(0.5), p90: q(0.9), min: s[0], max: s.at(-1) };
};

const site = await startBenchServer();
const url = `${site.base}/micro.html`;
const out = {
  reps: REPS,
  thinkMs: THINK_MS,
  startedAt: new Date().toISOString(),
  machine: { cpu: os.cpus()[0]?.model ?? 'unknown CPU', cores: os.cpus().length, memGB: Math.round(os.totalmem() / 2 ** 30), os: process.platform === 'darwin' ? `macOS ${execFileSync('sw_vers', ['-productVersion']).toString().trim()}` : `${os.type()} ${os.release()}` },
  backends: {},
};

for (const id of ONLY) {
  const backend = BACKENDS[id];
  const ad = ADAPTERS[id];
  console.log(`\n== ${backend.label}`);
  const started = await backend.start();
  const c = new McpClient({ ...started.mcp, name: id });
  const res = (out.backends[id] = { label: backend.label, ops: {} });
  try {
    await c.init();
    res.browser = (await started.cdp.send('Browser.getVersion').catch(() => null))?.product;
    const ctx = await ad.open(c, url);
    for (const op of OPS) {
      if (!ad[op.id]) continue;
      const times = [];
      const calls = [];
      const bytes = [];
      let ok = 0;
      let complete = 0;
      const errors = [];
      for (let i = 0; i < REPS + 1; i++) {
        let snap = '';
        if (op.fresh) {
          await Promise.all(ad.navigate(c, ctx, op.page ? site.base + op.page : url));
          if (!op.noSnapshot) snap = (await ad.snapshot(c, ctx)[0]).text;
        }
        await sleep(THINK_MS);
        const t = performance.now();
        let results;
        try {
          results = await Promise.all(await ad[op.id](c, ctx, op.takesUrl ? url : snap));
        } catch (e) {
          results = [{ isError: true, text: e.message, bytes: 0, images: 0 }];
        }
        const ms = performance.now() - t;
        await sleep(150); // let page handlers finish
        const r = results.at(-1);
        const ev = await pageEvents(started.cdp, '/micro.html').catch(() => []);
        const pass = !results.some((x) => x.isError) && op.check(r, ev);
        if (i === 0) continue; // warm-up
        times.push(ms);
        calls.push(results.length);
        bytes.push(results.reduce((n, x) => n + x.bytes, 0));
        if (op.complete?.(r)) complete++;
        if (pass) ok++;
        else if (errors.length < 2) errors.push((results.find((x) => x.isError)?.text || r.text || '').slice(0, 200));
      }
      res.ops[op.id] = { label: op.label, ...stats(times), calls: calls[0], bytes: Math.round(stats(bytes).median), success: ok / REPS, errors };
      if (op.complete) res.ops[op.id].complete = complete / REPS; // did the output hold the whole page?
      console.log(`  ${op.label.padEnd(44)} median ${stats(times).median.toFixed(0).padStart(5)} ms  ok ${ok}/${REPS}  ${calls[0]} call(s)  ${Math.round(stats(bytes).median)} B${errors.length ? '  ! ' + errors[0].replace(/\s+/g, ' ').slice(0, 90) : ''}`);
    }
  } catch (e) {
    res.error = e.message;
    console.log(`  FAILED: ${e.message}\n${c.stderr.slice(-500)}`);
  } finally {
    await c.close();
    await started.stop();
  }
}

out.finishedAt = new Date().toISOString();
fs.mkdirSync(path.join(HERE, 'results'), { recursive: true });
fs.writeFileSync(path.join(HERE, 'results', 'tool-bench.json'), JSON.stringify(out, null, 2));
await site.close();
process.exit(0);

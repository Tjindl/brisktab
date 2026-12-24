/**
 * Real-browser end-to-end tests: every MCP tool runs through the daemon and the real extension in
 * Chromium against local fixture pages. Run with `npm run test:browser` (needs a Chromium build;
 * see harness.mjs). Skips cleanly when none is installed.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { launchHarness, findChromium } from './harness.mjs';

const skip = findChromium() ? false : 'no Chromium build found (set BRISKTAB_CHROME_BIN)';
let h;
let tabId;

const js = async (code) => (await h.call('execute_js', { tab_id: tabId, code })).value;
const fresh = async () => {
  await h.call('navigate', { tab_id: tabId, url: `${h.baseUrl}/index.html` });
  return h.call('read_page', { tab_id: tabId });
};
const refFor = (snapshotText, pattern) => {
  const line = snapshotText.split('\n').find((l) => pattern.test(l));
  assert.ok(line, `no snapshot line matching ${pattern}\n${snapshotText}`);
  return line.match(/\[(e\d+)\]/)[1];
};

before(async () => {
  if (skip) return;
  h = await launchHarness();
  ({ tabId } = await h.call('tab_create', { url: `${h.baseUrl}/index.html` }));
});

after(async () => {
  await h?.close();
});

test('read_page: correct roles and names for form controls, file inputs, draggables, shadow DOM', { skip }, async () => {
  const { text } = await fresh();
  assert.match(text, /combobox(?! "Red Green")/, 'select is not named after its options');
  assert.doesNotMatch(text, /"Red Green"/);
  assert.match(text, /file-upload .*multiple/);
  assert.match(text, /"Card 1" .*draggable/);
  assert.match(text, /button "Shadow Button" \(shadow\)/);
});

test('read_page: says so when a huge page hits the element limit, even with a large budget', { skip }, async () => {
  await fresh();
  await js(`document.body.innerHTML = Array.from({ length: 2500 }, (_, i) => '<button>Add ' + i + '</button>').join(''); 1`);
  const { text } = await h.call('read_page', { tab_id: tabId, max_tokens: 200000 });
  assert.match(text, /Add 0\b/);
  assert.doesNotMatch(text, /Add 2499\b/);
  assert.match(text, /stopped at the 1600-element limit/);
  await fresh();
});

test('read_page: ref scopes the snapshot to a subtree', { skip }, async () => {
  const full = (await h.call('read_page', { tab_id: tabId })).text;
  const nameRef = refFor(full, /textbox "Name"/);
  const scoped = (await h.call('read_page', { tab_id: tabId, ref: nameRef })).text;
  assert.match(scoped, /ELEMENTS: 1 /);
  assert.match(scoped, /textbox "Name"/);
});

test('engine errors reach the agent verbatim (missing selector, stale ref)', { skip }, async () => {
  const { text } = await fresh();
  await assert.rejects(h.call('click', { tab_id: tabId, selector: '#nope' }), /No element matched selector "#nope"/);
  const ref = refFor(text, /button "Load more"/);
  await js('document.querySelector("#load").remove(), 1');
  await assert.rejects(h.call('click', { tab_id: tabId, ref }), /stale or detached\. Call read_page/);
});

test('execute_js runs code exactly once and returns expression values', { skip }, async () => {
  await fresh();
  // Valid as both a function body and an expression, and the body form returns undefined.
  await js('window.__runs = (window.__runs || 0) + 1');
  assert.equal(await js('return window.__runs'), 1);
  assert.equal(await js('1 + 1'), 2);
  assert.equal(await js('const a = 2; return a * 3;'), 6);
  assert.equal(await js('await Promise.resolve(7)'), 7);
});

test('click waits for the fetch it triggers, then returns with the new DOM in place', { skip }, async () => {
  await fresh();
  const t = performance.now();
  const res = await h.call('click', { tab_id: tabId, selector: '#load' });
  const ms = performance.now() - t;
  assert.equal(await js('document.querySelectorAll("#results li").length'), 3, 'results rendered before click returned');
  assert.ok(ms >= 250, `waited for the 250ms request (took ${ms.toFixed(0)}ms)`);
  assert.ok(ms < 1500, `but not much longer (took ${ms.toFixed(0)}ms)`);
  assert.ok(res.settledMs >= 0);
});

test('click with no side effects returns fast (no fixed sleeps)', { skip }, async () => {
  await h.call('click', { tab_id: tabId, selector: '#counter' });
  const xs = [];
  for (let i = 0; i < 5; i++) {
    const t = performance.now();
    await h.call('click', { tab_id: tabId, selector: '#counter' });
    xs.push(performance.now() - t);
  }
  const median = xs.sort((a, b) => a - b)[2];
  assert.ok(median < 110, `median no-op click ${median.toFixed(0)}ms`);
});

test('click: shadow DOM, double click, triple click selection', { skip }, async () => {
  const { text } = await fresh();
  await h.call('click', { tab_id: tabId, ref: refFor(text, /Shadow Button/) });
  assert.equal(await js('document.querySelector("x-widget").shadowRoot.querySelector("#shadowout").textContent'), 'shadow-clicked');

  await h.call('click', { tab_id: tabId, selector: '#counter', click_count: 2 });
  assert.equal(await js('document.querySelector("#counter").dataset.dbl'), '1');

  await h.call('click', { tab_id: tabId, selector: '#selectme', click_count: 3 });
  assert.match(await js('getSelection().toString()'), /^Triple click selects this whole paragraph/);
});

test('press_key repeat and type_text + Enter submits a real form navigation', { skip }, async () => {
  await fresh();
  await h.call('click', { tab_id: tabId, selector: '#keys' });
  await h.call('press_key', { tab_id: tabId, key: 'ArrowDown', repeat: 3 });
  assert.equal(await js('document.querySelector("#keys").dataset.count'), '3');

  const res = await h.call('type_text', { tab_id: tabId, selector: '#name', text: 'Ada', press_enter: true });
  assert.equal(res.navigated, true);
  assert.equal(res.title, 'Posted');
  assert.match(await js('document.body.innerText'), /name=Ada/);
});

test('navigate: bare host:port gets http://, back/forward work on agent-opened history', { skip }, async () => {
  const hostPort = h.baseUrl.replace('http://', '');
  const res = await h.call('navigate', { tab_id: tabId, url: `${hostPort}/index.html` });
  assert.equal(res.url, `${h.baseUrl}/index.html`);
  assert.equal(res.title, 'Fixture');
  await h.call('navigate', { tab_id: tabId, url: `${h.baseUrl}/big.html` });
  const back = await h.call('navigate', { tab_id: tabId, url: 'back' });
  assert.equal(back.title, 'Fixture');
  const fwd = await h.call('navigate', { tab_id: tabId, url: 'forward' });
  assert.equal(fwd.title, 'Big');
  await h.call('navigate', { tab_id: tabId, url: 'back' });
  const blankTab = await h.call('tab_create', { url: `${h.baseUrl}/index.html` });
  await assert.rejects(h.call('navigate', { tab_id: blankTab.tabId, url: 'back' }), /No previous page/);
  await h.call('tab_close', { tab_ids: [blankTab.tabId] });
});

test('navigate: the next action sees a page that kept rendering after load', { skip }, async () => {
  await h.call('navigate', { tab_id: tabId, url: `${h.baseUrl}/late-render.html` });
  const { text } = await h.call('extract_text', { tab_id: tabId });
  assert.match(text, /All rows rendered/);
  assert.match(text, /Row 12/);
});

test('navigate: the next read waits for content the page fetches after load', { skip }, async () => {
  await h.call('navigate', { tab_id: tabId, url: `${h.baseUrl}/fetch-render.html` });
  const { text } = await h.call('extract_text', { tab_id: tabId });
  assert.match(text, /Loaded from the server/);
  assert.match(text, /Order 2/);
});

test('upload_file: local paths into a file input, onto a drop zone, and from a screenshot', { skip }, async () => {
  const { text } = await fresh();
  const a = path.join(h.tmp, 'notes.txt');
  const b = path.join(h.tmp, 'pixel.png');
  fs.writeFileSync(a, 'hello upload');
  fs.writeFileSync(b, Buffer.from('89504e470d0a1a0a', 'hex'));

  await h.call('upload_file', { tab_id: tabId, ref: refFor(text, /file-upload/), paths: [a, b] });
  assert.equal(await js('document.querySelector("#fileinfo").textContent'), 'notes.txt:12,pixel.png:8');

  await h.call('upload_file', { tab_id: tabId, selector: '#drop', paths: [a] });
  assert.equal(await js('document.querySelector("#dropinfo").textContent'), 'notes.txt:12');

  const shot = await h.call('screenshot', { tab_id: tabId });
  await h.call('upload_file', { tab_id: tabId, selector: '#file', screenshot_id: shot.screenshotId, filename: 'page.jpg' });
  assert.match(await js('document.querySelector("#fileinfo").textContent'), /^page\.jpg:\d{3,}$/);

  await assert.rejects(h.call('upload_file', { tab_id: tabId, selector: '#file', paths: ['/definitely/missing.txt'] }), /file not found/);
});

test('drag: HTML5 draggable card onto a lane', { skip }, async () => {
  await fresh();
  const res = await h.call('drag', { tab_id: tabId, from_selector: '#card1', to_selector: '#lane' });
  assert.equal(res.html5, true);
  assert.equal(await js('document.querySelector("#laneinfo").textContent'), 'dropped:card1');
});

test('batch_actions: hover, type, select, wait, drag in one call', { skip }, async () => {
  await fresh();
  const res = await h.call('batch_actions', {
    tab_id: tabId,
    return_snapshot: 'none',
    actions: [
      { action: 'hover', selector: '#submit' },
      { action: 'type', selector: '#name', text: 'Grace' },
      { action: 'select', selector: '#color', value: 'Green' },
      { action: 'wait', ms: 20 },
      { action: 'drag', from_selector: '#card1', to_selector: '#lane' },
    ],
  });
  assert.equal(res.completedSteps, 5, res.text);
  assert.equal(await js('document.querySelector("#name").value + "|" + document.querySelector("#color").value'), 'Grace|g');
  assert.equal(await js('document.querySelector("#laneinfo").textContent'), 'dropped:card1');
});

test('screenshot: back-to-back captures succeed (rate limit handled), region zoom, Set-of-Marks', { skip }, async () => {
  const [s1, s2] = await Promise.all([h.call('screenshot', { tab_id: tabId }), h.call('screenshot', { tab_id: tabId })]);
  assert.equal(s1.mimeType, 'image/jpeg');
  assert.notEqual(s1.screenshotId, s2.screenshotId);
  assert.equal(s1.width, 1280);

  const z = await h.call('screenshot', { tab_id: tabId, region: [0, 0, 200, 100] });
  assert.equal(z.width, 200);
  assert.equal(z.height, 100);

  const som = await h.call('screenshot', { tab_id: tabId, annotate: true });
  assert.match(som.legend, /\[e\d+\] button "Submit"/);
});

test('screenshot: paced by Chrome\'s real quota (2 per 1 s window), not a fixed gap', { skip }, async () => {
  await new Promise((r) => setTimeout(r, 1100)); // let any earlier capture window close
  const t = performance.now();
  await h.call('screenshot', { tab_id: tabId });
  await h.call('screenshot', { tab_id: tabId });
  // A fixed 510 ms gap between captures would put this above 510 ms.
  assert.ok(performance.now() - t < 450, `two captures in a fresh window took ${Math.round(performance.now() - t)} ms`);
  // Beyond the quota, captures wait for the next window instead of failing.
  for (let i = 0; i < 5; i++) assert.equal((await h.call('screenshot', { tab_id: tabId })).mimeType, 'image/jpeg');
});

test('console and network capture start on first touch; fetch streams are not blocked', { skip }, async () => {
  await fresh();
  await h.call('click', { tab_id: tabId, selector: '#err' });
  const con = await h.call('inspect_console', { tab_id: tabId, level: 'error' });
  assert.ok(con.entries.some((e) => /fixture-error 42/.test(e.text)), JSON.stringify(con));
  const net = await h.call('inspect_network', { tab_id: tabId, failed_only: true });
  assert.ok(net.entries.some((e) => e.url.includes('/api/fail') && e.status === 500), JSON.stringify(net));

  const headersMs = await js('(async () => { const t = performance.now(); await fetch("/api/stream?ms=1500"); return performance.now() - t; })()');
  assert.ok(headersMs < 1000, `fetch resolved after ${Math.round(headersMs)}ms (should not wait for the body)`);
});

test('wait_for: text that appears after an async request', { skip }, async () => {
  await fresh();
  await js('setTimeout(() => document.body.insertAdjacentHTML("beforeend", "<p>late arrival</p>"), 300), 1');
  const res = await h.call('wait_for', { tab_id: tabId, text: 'late arrival', timeout_ms: 3000 });
  assert.equal(res.matched, true);
});

test('record_gif: start, act, export writes a valid animated GIF', { skip }, async () => {
  await fresh();
  const out = path.join(h.tmp, 'flow.gif');
  await h.call('record_gif', { action: 'start', tab_id: tabId, max_width: 480 });
  await h.call('click', { tab_id: tabId, selector: '#load' });
  await h.call('type_text', { tab_id: tabId, selector: '#name', text: 'GIF' });
  await h.call('click', { tab_id: tabId, selector: '#agree' });
  await new Promise((r) => setTimeout(r, 1700)); // frames are captured asynchronously at <=2/s
  const status = await h.call('record_gif', { action: 'stop' });
  assert.ok(status.frames >= 3, `frames: ${status.frames}`);
  const res = await h.call('record_gif', { action: 'export', path: out });
  assert.equal(res.savedTo, out);
  const buf = fs.readFileSync(out);
  assert.equal(buf.subarray(0, 6).toString('latin1'), 'GIF89a');
  assert.equal(buf.readUInt16LE(6), 480);
  assert.equal(res.gifBase64, undefined, 'base64 is not sent back to the model');
  await h.call('record_gif', { action: 'clear' });
});

test('list_browsers / select_browser', { skip }, async () => {
  const list = await h.call('list_browsers');
  assert.equal(list.count, 1);
  const [b] = list.browsers;
  assert.ok(b.browser_id && b.name, JSON.stringify(b));
  const sel = await h.call('select_browser', { browser_id: b.browser_id });
  assert.equal(sel.selectionMode, 'pinned');
  assert.equal((await h.call('tabs_list')).count > 0, true, 'calls still route to the pinned browser');
  await h.call('select_browser', {});
});

test('scroll: the container under a point, and the page', { skip }, async () => {
  await fresh();
  const box = await js('(() => { const el = document.querySelector("#scroller"); el.scrollIntoView({ block: "center" }); const r = el.getBoundingClientRect(); return [r.left + 20, r.top + 20]; })()');
  const inner = await h.call('scroll', { tab_id: tabId, x: box[0], y: box[1], direction: 'down', amount: 150 });
  assert.equal(inner.scrollY, 150);
  assert.equal(await js('document.querySelector("#scroller").scrollTop'), 150);

  await h.call('navigate', { tab_id: tabId, url: `${h.baseUrl}/big.html` });
  const res = await h.call('scroll', { tab_id: tabId, direction: 'down', amount: 900 });
  assert.equal(res.scrollY, 900);
  const top = await h.call('scroll', { tab_id: tabId, direction: 'top' });
  assert.equal(top.scrollY, 0);
});

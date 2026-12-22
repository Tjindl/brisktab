#!/usr/bin/env node
/**
 * Real-browser latency benchmark: median wall-clock ms per tool call, measured from the MCP
 * session side (includes daemon IPC + WebSocket + extension + page work).
 * Usage: node scripts/bench-browser.mjs [--runs 15]
 */
import { launchHarness } from '../tests/browser/harness.mjs';

const runsIdx = process.argv.indexOf('--runs');
const RUNS = runsIdx > 0 ? Number(process.argv[runsIdx + 1]) : 15;

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

async function time(fn) {
  const t = performance.now();
  await fn();
  return performance.now() - t;
}

const h = await launchHarness();
const rows = [];
try {
  const { tabId } = await h.call('tab_create', { url: `${h.baseUrl}/index.html` });
  await h.call('read_page', { tab_id: tabId });

  const bench = async (label, fn, { setup } = {}) => {
    const xs = [];
    for (let i = 0; i < RUNS; i++) {
      if (setup) await setup();
      xs.push(await time(fn));
    }
    rows.push([label, median(xs).toFixed(1), Math.min(...xs).toFixed(1), Math.max(...xs).toFixed(1)]);
  };

  await bench('tabs_list', () => h.call('tabs_list'));
  await bench('read_page (interactive)', () => h.call('read_page', { tab_id: tabId }));
  await bench('read_page (diff)', () => h.call('read_page', { tab_id: tabId, diff: true }));
  await bench('find_elements', () => h.call('find_elements', { tab_id: tabId, query: 'submit' }));
  await bench('click (no DOM change)', () => h.call('click', { tab_id: tabId, selector: '#counter' }));
  await bench('type_text', () => h.call('type_text', { tab_id: tabId, selector: '#name', text: 'hello world' }));
  await bench('press_key', () => h.call('press_key', { tab_id: tabId, key: 'a' }));
  await bench('screenshot (jpeg)', () => h.call('screenshot', { tab_id: tabId }), { setup: () => new Promise((r) => setTimeout(r, 600)) });
  await bench('execute_js', () => h.call('execute_js', { tab_id: tabId, code: 'document.title' }));
  await bench('extract_text', () => h.call('extract_text', { tab_id: tabId }));
  await bench(
    'batch 4 steps (type,type,select,click)',
    () =>
      h.call('batch_actions', {
        tab_id: tabId,
        return_snapshot: 'none',
        actions: [
          { action: 'type', selector: '#name', text: 'a' },
          { action: 'type', selector: '#bio', text: 'b' },
          { action: 'select', selector: '#color', value: 'Green' },
          { action: 'click', selector: '#counter' },
        ],
      })
  );
  await bench('navigate (same-origin)', () => h.call('navigate', { tab_id: tabId, url: `${h.baseUrl}/index.html` }));

  const big = await h.call('tab_create', { url: `${h.baseUrl}/big.html` });
  await bench('read_page big (4k rows)', () => h.call('read_page', { tab_id: big.tabId }), { setup: () => {} });

  console.log('\n tool                                      median     min      max   (ms, n=' + RUNS + ')');
  for (const [label, med, min, max] of rows) {
    console.log(' ' + label.padEnd(40) + med.padStart(8) + min.padStart(8) + max.padStart(9));
  }
} finally {
  await h.close();
}

/**
 * Per-app access: the app name an MCP client reports reaches the extension, the side panel lists
 * it with a switch, and turning it off stops that app's calls with a message the agent can act on.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { launchHarness, findChromium } from './harness.mjs';

const skip = findChromium() ? false : 'no Chromium build found (set BRISKTAB_CHROME_BIN)';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let h;

before(async () => {
  if (!skip) h = await launchHarness();
});
after(async () => h?.close());

const state = async () => (await h.extEval(`chrome.runtime.sendMessage({type:'bt_get_state'}).then(r => r.data)`)) || {};

async function until(check, what) {
  for (let i = 0; i < 100; i++) {
    const v = await check();
    if (v) return v;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${what}`);
}

test('turning an app off in the side panel stops its calls, and turning it on lets them through', { skip, timeout: 60000 }, async () => {
  h.client.setClientName('Cursor');
  await until(async () => (await state()).settings?.knownApps?.includes('Cursor'), 'Cursor to be remembered');

  const panel = await h.extPage('sidepanel/sidepanel.html');
  const inPanel = async (expression) => {
    const r = await h.cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, panel.sessionId);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  await until(() => inPanel(`document.getElementById('statusText').textContent === 'Connected to Cursor'`), 'the status line to name Cursor');
  await inPanel(`document.getElementById('btnOpenSettings').click()`);
  const row = await inPanel(`document.getElementById('appsList').textContent.replace(/\\s+/g, ' ').trim()`);
  assert.match(row, /^Cursor\s*Connected now$/);

  await inPanel(`document.querySelector('#appsList input[data-app="Cursor"]').click()`);
  await until(async () => (await state()).settings?.blockedApps?.includes('Cursor'), 'Cursor to be turned off');
  await assert.rejects(h.call('tabs_list'), /The user turned off Brisktab for Cursor, so Cursor can't use Chrome\. Don't retry/);
  await until(() => inPanel(`document.getElementById('statusText').textContent === 'Cursor connected, turned off'`), 'the status line to say so');
  const log = (await state()).recorder.entries[0];
  assert.equal(log.ok, false, 'the refused call is in the activity log');

  await inPanel(`document.querySelector('#appsList input[data-app="Cursor"]').click()`);
  await until(async () => !(await state()).settings?.blockedApps?.includes('Cursor'), 'Cursor to be turned back on');
  const tabs = await h.call('tabs_list');
  assert.ok(Array.isArray(tabs.tabs), JSON.stringify(tabs).slice(0, 200));

  if (process.env.BRISKTAB_SHOT) await h.capturePage(panel.sessionId, process.env.BRISKTAB_SHOT, { width: 400, height: 900 });
});

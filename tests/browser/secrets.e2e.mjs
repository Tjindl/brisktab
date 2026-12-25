/**
 * Passwords, one-time codes and card details never leave the page through Brisktab: not in what
 * the agent reads, and not in the side panel's activity log or its Playwright export. Ordinary
 * fields are unaffected.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { launchHarness, findChromium } from './harness.mjs';

const skip = findChromium() ? false : 'no Chromium build found (set BRISKTAB_CHROME_BIN)';
const SECRETS = ['prefilled-SECRET-1', 'SECRET-OTP-424242', 'SECRET-CARD-4111', 'typed-SECRET'];
let h;
let tab;
before(async () => {
  if (skip) return;
  h = await launchHarness();
  tab = (await h.call('tab_create', { url: h.baseUrl + '/login.html' })).tabId;
});
after(async () => h?.close());

const leaked = (v) => SECRETS.filter((s) => JSON.stringify(v).includes(s));

test('nothing the agent reads shows a secret field, and ordinary fields still show their values', { skip, timeout: 60000 }, async () => {
  await h.call('type_text', { tab_id: tab, selector: '#p', text: 'typed-SECRET-a' });
  const reads = {
    interactive: await h.call('read_page', { tab_id: tab, mode: 'interactive' }),
    full: await h.call('read_page', { tab_id: tab, mode: 'full' }),
    text: await h.call('read_page', { tab_id: tab, mode: 'text' }),
    find: await h.call('find_elements', { tab_id: tab, query: 'code' }),
    batch: await h.call('read_tabs_batch', { tab_ids: [tab], format: 'interactive' }),
    snapshot: await h.call('batch_actions', { tab_id: tab, actions: [{ action: 'click', selector: '#u' }], return_snapshot: 'full' }),
    legend: (await h.call('screenshot', { tab_id: tab, annotate: true })).legend,
  };
  for (const [name, r] of Object.entries(reads)) assert.deepEqual(leaked(r), [], name);
  assert.match(reads.interactive.text, /ada@example\.com/, 'an email field still shows its value');
  assert.match(reads.interactive.text, /••••••/, 'a filled secret field reads as filled');
});

test('text typed into a secret field stays out of the activity log and the Playwright export', { skip, timeout: 60000 }, async () => {
  const typed = await h.call('type_text', { tab_id: tab, selector: '#p', text: 'typed-SECRET-b' });
  assert.equal(typed.secret, true);
  assert.equal((await h.call('type_text', { tab_id: tab, selector: '#otp', text: 'typed-SECRET-c', trusted: true })).secret, true);
  await h.call('batch_actions', {
    tab_id: tab,
    actions: [{ action: 'type', selector: '#u', text: 'grace@example.com' }, { action: 'type', selector: '#cc', text: 'typed-SECRET-d' }],
    return_snapshot: 'none',
  });
  const state = await h.extEval(`chrome.runtime.sendMessage({ type: 'bt_get_state' })`);
  const script = await h.extEval(`chrome.runtime.sendMessage({ type: 'bt_export_playwright' }).then((r) => r.script)`);
  assert.deepEqual(leaked(state), [], 'activity log');
  assert.deepEqual(leaked(script), [], 'Playwright export');
  assert.match(JSON.stringify(state), /grace@example\.com/, 'ordinary typing is still logged');
});

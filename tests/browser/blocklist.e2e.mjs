/**
 * A site the user blocked stays off-limits however the agent tries to get there: opening it,
 * navigating to it, a batch's navigate step, a link click mid-batch, a redirect, a batch read.
 * The test pages are served on 127.0.0.1; the same server as "localhost" is the blocked site.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { launchHarness, findChromium } from './harness.mjs';

const skip = findChromium() ? false : 'no Chromium build found (set BRISKTAB_CHROME_BIN)';
let h;
let blockedPage;
const BLOCKED = /^The user blocked localhost in Brisktab \(rule "localhost"\)/;

before(async () => {
  if (skip) return;
  h = await launchHarness();
  blockedPage = h.baseUrl.replace('127.0.0.1', 'localhost') + '/dialogs.html';
  await h.extEval(`chrome.runtime.sendMessage({ type: 'bt_update_settings', patch: { blockedDomains: ['chrome://*', 'chrome-extension://*', 'localhost'] } })`);
});
after(async () => h?.close());

const blockedTabs = () => h.extEval(`chrome.tabs.query({}).then((ts) => ts.filter((t) => (t.url || t.pendingUrl || '').includes('//localhost')).length)`);
const refusal = (tool, args) => h.call(tool, args).then((r) => assert.fail(`${tool} ran: ${JSON.stringify(r)}`), (e) => e.message);

test("tab_create, navigate and a batch's navigate step never open a blocked site", { skip, timeout: 30000 }, async () => {
  const start = await h.call('tab_create', { url: h.baseUrl + '/' });
  assert.match(await refusal('tab_create', { url: blockedPage }), /won't open it/);
  assert.match(await refusal('navigate', { tab_id: start.tabId, url: blockedPage }), BLOCKED);
  const batch = { tab_id: start.tabId, actions: [{ action: 'navigate', url: blockedPage }, { action: 'click', selector: '#alert' }] };
  assert.match(await refusal('batch_actions', batch), BLOCKED);
  assert.equal(await blockedTabs(), 0, 'no tab went to the blocked site');
  assert.equal((await h.call('execute_js', { tab_id: start.tabId, code: 'location.href' })).value, h.baseUrl + '/');
});

test('a link clicked mid-batch to a blocked site stops the batch, and nothing of the page comes back', { skip, timeout: 30000 }, async () => {
  const t = await h.call('tab_create', { url: h.baseUrl + '/' });
  await h.call('execute_js', { tab_id: t.tabId, code: `document.body.insertAdjacentHTML('afterbegin', '<a id="out" href="${blockedPage}">Out</a>')` });
  const r = await h.call('batch_actions', {
    tab_id: t.tabId,
    actions: [{ action: 'click', selector: '#out' }, { action: 'wait', ms: 500 }, { action: 'click', selector: '#alert' }],
  });
  assert.match(r.text, /\[1\] wait: FAIL \(The user blocked localhost/);
  assert.doesNotMatch(r.text, /\[2\] click: OK/);
  assert.match(r.text, /The tab is now on http:\/\/localhost:\d+\/dialogs\.html\. The user blocked localhost/);
  // Words on the blocked page (its URL, dialogs.html, is lowercase).
  assert.doesNotMatch(r.text, /Dialogs|Delete|Save|Ready/, 'none of the blocked page is shown');
});

test('a redirect onto a blocked site is reported without the page, and the tab stays off-limits', { skip, timeout: 30000 }, async () => {
  const via = `${h.baseUrl}/redirect?to=${encodeURIComponent(blockedPage)}`;
  const opened = await h.call('tab_create', { url: via });
  assert.equal(opened.blocked, true);
  assert.equal(opened.title, undefined);
  assert.match(opened.note, /^The tab ended up on http:\/\/localhost:\d+\/dialogs\.html\. The user blocked localhost/);

  const t = await h.call('tab_create', { url: h.baseUrl + '/' });
  const nav = await h.call('navigate', { tab_id: t.tabId, url: via });
  assert.equal(nav.blocked, true);
  assert.equal(nav.title, undefined);
  assert.match(await refusal('read_page', { tab_id: t.tabId }), BLOCKED);
});

test('read_tabs_batch reads the allowed tabs and refuses the blocked one, even while it is the active tab', { skip, timeout: 30000 }, async () => {
  const allowed = await h.call('tab_create', { url: h.baseUrl + '/', active: false });
  const blocked = await h.call('tab_create', { url: `${h.baseUrl}/redirect?to=${encodeURIComponent(blockedPage)}` });
  const focused = await h.call('tab_focus', { tab_id: blocked.tabId });
  assert.equal(focused.blocked, true);
  assert.equal(focused.title, undefined);
  const listed = (await h.call('tabs_list', {})).tabs.find((t) => t.id === blocked.tabId);
  assert.equal(listed.blocked, true);
  assert.equal(listed.title, '', "a blocked tab's title isn't listed");
  assert.match(listed.url, /^http:\/\/localhost:/, 'its URL is, to tell tabs apart');
  const r = await h.call('read_tabs_batch', { tab_ids: [allowed.tabId, blocked.tabId] });
  assert.match(r.text, new RegExp(`=== TAB ${allowed.tabId}: Fixture ===`));
  assert.match(r.text, new RegExp(`=== TAB ${blocked.tabId}: ERROR ===\\nThe user blocked localhost`));
  assert.doesNotMatch(r.text, /Dialogs/);
});

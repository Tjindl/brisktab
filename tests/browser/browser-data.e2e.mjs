/**
 * Browser data (history, bookmarks, downloads), the approvals guarding them, approval
 * notifications, and screenshots of background tabs, in real Chromium.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { launchHarness, findChromium } from './harness.mjs';

const skip = findChromium() ? false : 'no Chromium build found (set BRISKTAB_CHROME_BIN)';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let fresh; // optional permissions not granted, as after a normal install
let granted; // optional permissions already granted

before(async () => {
  if (skip) return;
  [fresh, granted] = await Promise.all([launchHarness(), launchHarness({ grantOptional: true })]);
});
after(async () => Promise.all([fresh?.close(), granted?.close()]));

const pending = async (h) => (await h.extEval(`chrome.runtime.sendMessage({type:'bt_get_state'}).then(r => r.data.pendingApprovals)`)) || [];
const resolve = (h, id, decision) => h.extEval(`chrome.runtime.sendMessage({type:'bt_resolve_approval', id:${JSON.stringify(id)}, decision:${JSON.stringify(decision)}})`);

/** Start a tool call, wait for its approval card, answer it, return the call's outcome. */
async function callWithAnswer(h, tool, args, decision) {
  const call = h.call(tool, args).then((v) => ({ ok: true, v }), (e) => ({ ok: false, e }));
  let ask;
  for (let i = 0; i < 100 && !ask; i++) {
    [ask] = await pending(h);
    if (!ask) await sleep(30);
  }
  assert.ok(ask, `${tool} should wait for approval`);
  await resolve(h, ask.id, decision);
  return { ask, ...(await call) };
}

test('"Ask every time" asks before opening a tab at an address; deny opens nothing', { skip }, async () => {
  const setMode = (mode) => granted.extEval(`chrome.runtime.sendMessage({type:'bt_update_settings',patch:{permissionMode:${JSON.stringify(mode)}}})`);
  const url = `${granted.baseUrl}/index.html?ask-first`;
  const opened = () => granted.extEval(`chrome.tabs.query({}).then(ts => ts.filter(t => (t.pendingUrl || t.url || '').includes('ask-first')).length)`);
  await setMode('strict');
  try {
    const denied = await callWithAnswer(granted, 'tab_create', { url }, 'deny');
    assert.equal(denied.ok, false);
    assert.match(denied.e.message, /denied/);
    assert.equal(await opened(), 0);

    const allowed = await callWithAnswer(granted, 'tab_create', { url }, 'allow');
    assert.equal(allowed.ok, true);
    assert.equal(await opened(), 1);
  } finally {
    await setMode('autopilot');
  }
});

test('fresh install: browser-data tools ask for the Chrome permission first; deny is reported', { skip }, async () => {
  const r = await callWithAnswer(fresh, 'bookmarks_search', { query: 'x' }, 'deny');
  assert.equal(r.ask.grant, 'bookmarks');
  assert.equal(r.ok, false);
  assert.match(r.e.message, /denied/);

  // While waiting, a system notification is shown because no side panel is open.
  const call = fresh.call('downloads', {}).catch((e) => e);
  let ask;
  for (let i = 0; i < 100 && !ask; i++) [ask] = await pending(fresh), ask || (await sleep(30));
  let notes = {};
  for (let i = 0; i < 50 && !notes[`bt-approval:${ask.id}`]; i++) {
    notes = await fresh.extEval('chrome.notifications.getAll()');
    if (!notes[`bt-approval:${ask.id}`]) await sleep(30);
  }
  assert.ok(notes[`bt-approval:${ask.id}`], 'notification shown for the pending ask');
  await resolve(fresh, ask.id, 'allow'); // "Allow" without Chrome granting it
  assert.match((await call).message, /permission was not granted/);
  assert.deepEqual(Object.keys(await fresh.extEval('chrome.notifications.getAll()')), [], 'notification cleared once answered');
});

test('history_search asks every time, even in Autopilot with the permission granted', { skip }, async () => {
  const { tabId } = await granted.call('tab_create', { url: `${granted.baseUrl}/index.html?visited=zebra-42` });
  await granted.call('tab_close', { tab_ids: [tabId] });

  const yes = await callWithAnswer(granted, 'history_search', { query: 'zebra-42' }, 'allow');
  assert.equal(yes.ask.alwaysAsk, true);
  assert.equal(yes.ok, true, yes.e?.message);
  assert.ok(yes.v.items.some((i) => i.url.includes('visited=zebra-42')), JSON.stringify(yes.v));

  const again = await callWithAnswer(granted, 'history_search', { query: 'zebra-42' }, 'trust_domain');
  assert.equal(again.ok, false, 'there is no always-allow for history');
});

test('bookmarks_search returns folder paths', { skip }, async () => {
  await granted.extEval(`(async () => {
    const folder = await chrome.bookmarks.create({ parentId: '1', title: 'Work' });
    await chrome.bookmarks.create({ parentId: folder.id, title: 'Quarterly numbers', url: 'https://example.com/q3' });
  })()`);
  const r = await granted.call('bookmarks_search', { query: 'quarterly' });
  assert.equal(r.count, 1);
  assert.equal(r.items[0].url, 'https://example.com/q3');
  assert.match(r.items[0].folder, /Work$/);
});

test('downloads: wait catches a download the previous click started, then list shows it', { skip }, async () => {
  const { tabId } = await granted.call('tab_create', { url: `${granted.baseUrl}/index.html` });
  await granted.call('execute_js', {
    tab_id: tabId,
    code: `const a = document.createElement('a'); a.href = '/download?name=invoice-7.csv&ms=300'; a.textContent = 'Download invoice'; document.body.prepend(a); 1`,
  });
  await granted.call('click', { tab_id: tabId, target_text: 'Download invoice' });
  const t0 = performance.now();
  const { download } = await granted.call('downloads', { action: 'wait', filename_contains: 'invoice-7' });
  assert.equal(download.state, 'complete');
  assert.ok(download.file.endsWith('invoice-7.csv'), download.file);
  assert.equal(fs.readFileSync(download.file, 'utf8'), 'id,total\n1,42\n');
  console.log(`# download wait returned ${(performance.now() - t0).toFixed(0)}ms after the click`);

  const list = await granted.call('downloads', { query: 'invoice-7' });
  assert.equal(list.items[0].file, download.file);

  await assert.rejects(granted.call('downloads', { action: 'wait', filename_contains: 'nope', timeout_ms: 300 }), /No download started within 300 ms/);
});

test('screenshot of a background tab gives the window back to the tab the user had open', { skip }, async () => {
  const user = await granted.call('tab_create', { url: `${granted.baseUrl}/index.html?user` });
  const agent = await granted.call('tab_create', { url: `${granted.baseUrl}/chat.html`, active: false });
  const shot = await granted.call('screenshot', { tab_id: agent.tabId });
  assert.ok(shot.width > 0);
  const tabs = await granted.call('tabs_list');
  assert.equal(tabs.tabs.find((t) => t.active && t.id === user.tabId)?.id, user.tabId, 'user tab is in front again');
});

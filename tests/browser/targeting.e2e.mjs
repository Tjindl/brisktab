/** Text targeting, trusted input for rich editors, and debugger auto-detach, in real Chromium. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { launchHarness, findChromium } from './harness.mjs';

const skip = findChromium() ? false : 'no Chromium build found (set BRISKTAB_CHROME_BIN)';
let h;
let tabId;
const js = async (code) => (await h.call('execute_js', { tab_id: tabId, code })).value;
const open = (page) => h.call('navigate', { tab_id: tabId, url: `${h.baseUrl}/${page}` });

/** Is Chrome's debugger (the extension's chrome.debugger) attached to our page? */
async function debuggerAttached() {
  const { targetInfos } = await h.cdp.send('Target.getTargets');
  return targetInfos.find((t) => t.type === 'page' && t.url.startsWith(h.baseUrl))?.attached === true;
}

before(async () => {
  if (skip) return;
  h = await launchHarness();
  ({ tabId } = await h.call('tab_create', { url: `${h.baseUrl}/index.html` }));
});
after(async () => h?.close());

test('target_text: click, type by placeholder, select, drag, role filter', { skip }, async () => {
  await open('index.html');
  const res = await h.call('click', { tab_id: tabId, target_text: 'Load more' });
  assert.equal(res.matched, 'Load more');
  assert.equal(await js('document.querySelectorAll("#results li").length'), 3);

  await h.call('type_text', { tab_id: tabId, target_text: 'Your name', text: 'Ada' });
  await h.call('select_option', { tab_id: tabId, target_text: 'color', value: 'Green' });
  assert.equal(await js('document.querySelector("#name").value + "|" + document.querySelector("#color").value'), 'Ada|g');

  await h.call('drag', { tab_id: tabId, from_text: 'Card 1', to_text: 'Lane' });
  assert.equal(await js('document.querySelector("#laneinfo").textContent'), 'dropped:card1');

  const sub = await h.call('click', { tab_id: tabId, target_text: 'submit', target_role: 'button' });
  assert.equal(sub.navigated, true);
});

test('target_text: exact match beats a longer one; equal matches are flagged; misses suggest', { skip }, async () => {
  await open('chat.html');
  const r = await h.call('click', { tab_id: tabId, target_text: 'Ada Lovelace' });
  assert.equal(await js('document.querySelector("#open").textContent'), 'Ada Lovelace');
  assert.equal(r.ambiguous, undefined);

  const dup = await h.call('click', { tab_id: tabId, target_text: 'Reply' });
  assert.equal(dup.ambiguous, 2);

  await assert.rejects(h.call('click', { tab_id: tabId, target_text: 'Grace Hoppers chat' }), /No element matches text.*Similar: "Grace Hopper"/);
});

test('rich editor: synthetic typing is ignored, trusted batch sends a multi-line message in one call', { skip }, async () => {
  await open('chat.html');
  const flow = (trusted) =>
    h.call('batch_actions', {
      tab_id: tabId,
      trusted,
      return_snapshot: 'none',
      actions: [
        { action: 'click', target_text: 'Grace Hopper' },
        { action: 'type', target_text: 'Type a message', text: 'Hello\nsecond line', press_enter: true },
      ],
    });

  await flow(false);
  assert.equal(await js('document.querySelector("#messages").textContent'), '', 'fixture really rejects synthetic input');

  const t0 = performance.now();
  const res = await flow(true);
  const ms = performance.now() - t0;
  assert.equal(res.completedSteps, 2, res.text);
  assert.match(res.text, /matched "Type a message", trusted/);
  assert.equal(await js('document.querySelector("#messages").textContent'), '[Grace Hopper] Hello\nsecond line\n');
  assert.equal(await js('document.querySelector("#composer").textContent'), '', 'composer cleared after send');
  console.log(`# whole send flow (open chat + type 2 lines + send) in one call: ${ms.toFixed(0)}ms`);
});

test('trusted: clear replaces existing text, and keys carry real key codes', { skip }, async () => {
  await open('index.html');
  await h.call('type_text', { tab_id: tabId, selector: '#name', text: 'first', trusted: true });
  await h.call('type_text', { tab_id: tabId, selector: '#name', text: 'second', trusted: true });
  assert.equal(await js('document.querySelector("#name").value'), 'second');

  await js('window.__k = []; document.querySelector("#keys").addEventListener("keydown", (e) => __k.push([e.key, e.keyCode, e.code])), 1');
  await h.call('press_key', { tab_id: tabId, target_text: 'keys', key: 'Enter', trusted: true });
  await h.call('press_key', { tab_id: tabId, key: 'a', trusted: true });
  assert.deepEqual(await js('__k'), [
    ['Enter', 13, 'Enter'],
    ['a', 65, 'KeyA'],
  ]);
});

test('debugger auto-detaches after trusted input goes idle; cdp_command sessions stay attached', { skip }, async () => {
  await open('index.html');
  await h.call('click', { tab_id: tabId, selector: '#counter', trusted: true });
  assert.equal(await debuggerAttached(), true, 'attached while acting');
  await new Promise((r) => setTimeout(r, 4600));
  assert.equal(await debuggerAttached(), false, 'detached once idle');

  await h.call('cdp_command', { tab_id: tabId, method: 'Runtime.evaluate', params: { expression: '1' } });
  await h.call('click', { tab_id: tabId, selector: '#counter', trusted: true });
  await new Promise((r) => setTimeout(r, 4600));
  assert.equal(await debuggerAttached(), true, 'explicit cdp_command session is not auto-detached');
  await h.call('cdp_command', { tab_id: tabId, method: 'Runtime.evaluate', params: { expression: '1' }, detach_after: true });
  assert.equal(await debuggerAttached(), false);
});

test('trusted input works in a background tab and gives the window back to the user', { skip }, async () => {
  const user = await h.call('tab_create', { url: `${h.baseUrl}/index.html?user` });
  const agent = await h.call('tab_create', { url: `${h.baseUrl}/chat.html`, active: false });
  const t0 = performance.now();
  const res = await h.call('batch_actions', {
    tab_id: agent.tabId,
    trusted: true,
    return_snapshot: 'none',
    actions: [
      { action: 'click', target_text: 'Grace Hopper' },
      { action: 'type', target_text: 'Type a message', text: 'From the background', press_enter: true },
    ],
  });
  const ms = performance.now() - t0;
  assert.equal(res.completedSteps, 2, res.text);
  const sent = (await h.call('execute_js', { tab_id: agent.tabId, code: 'document.querySelector("#messages").textContent' })).value;
  assert.equal(sent, '[Grace Hopper] From the background\n');
  assert.ok(ms < 2000, `took ${ms.toFixed(0)}ms`);
  const tabs = await h.call('tabs_list');
  assert.equal(tabs.tabs.find((t) => t.active)?.id, user.tabId, "user's tab is in front again");
  await h.call('tab_close', { tab_ids: [user.tabId, agent.tabId] });
});

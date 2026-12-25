/**
 * Page dialogs (alert, confirm, prompt) stop a page until someone answers, and Chrome gives an
 * extension no way to answer one that is already open. Dialogs Brisktab's actions open are
 * answered as they open; others are the user's, and calls on that tab fail fast instead of hanging.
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

let pages = 0;
const open = async () => (await h.call('tab_create', { url: `${h.baseUrl}/dialogs.html?page=${++pages}` })).tabId;
const js = async (tabId, code) => (await h.call('execute_js', { tab_id: tabId, code })).value;

test('a confirm opened by a click is answered Cancel by default, and the result says so', { skip, timeout: 30000 }, async () => {
  const tab = await open();
  const t0 = Date.now();
  const r = await h.call('click', { tab_id: tab, selector: '#confirm' });
  assert.ok(Date.now() - t0 < 5000, `the click didn't hang (${Date.now() - t0} ms)`);
  assert.equal(await js(tab, 'window.answer'), false, 'Cancel: the page goes on as if the user said no');
  assert.equal(r.dialogs?.length, 1, JSON.stringify(r));
  assert.match(r.dialogs[0], /confirm dialog: "Delete everything\?"\. Brisktab answered Cancel.*handle_dialog with accept: true/);
});

test('handle_dialog answers the next dialog as asked: OK, and a prompt with text', { skip, timeout: 30000 }, async () => {
  const tab = await open();
  assert.match((await h.call('handle_dialog', { tab_id: tab, accept: true })).note, /answered OK/);
  const r = await h.call('click', { tab_id: tab, selector: '#confirm' });
  assert.equal(await js(tab, 'window.answer'), true);
  assert.match(r.dialogs[0], /answered OK, as handle_dialog asked/);

  await h.call('handle_dialog', { tab_id: tab, accept: true, prompt_text: 'Ada' });
  await h.call('click', { tab_id: tab, selector: '#prompt' });
  assert.equal(await js(tab, 'window.typed'), 'Ada');

  // One handle_dialog answers one dialog: the next falls back to Cancel.
  await h.call('click', { tab_id: tab, selector: '#prompt' });
  assert.equal(await js(tab, 'window.typed'), null);
});

test('alerts are closed, and dialogs inside a batch and from execute_js are answered too', { skip, timeout: 30000 }, async () => {
  const tab = await open();
  const b = await h.call('batch_actions', { tab_id: tab, actions: [{ action: 'click', selector: '#alert' }, { action: 'click', selector: '#confirm' }] });
  assert.match(b.text, /\[0\] click: OK, The page showed an alert: "Saved"\. Brisktab closed it/);
  assert.match(b.text, /\[1\] click: OK, The page showed a confirm dialog/);
  assert.equal(await js(tab, 'window.alerted'), true);

  const r = await h.call('execute_js', { tab_id: tab, code: 'confirm("From code?")' });
  assert.equal(r.value, false);
  assert.match(r.dialogs?.[0] || '', /"From code\?"/);
});

test('a trusted click that opens a dialog is answered too', { skip, timeout: 30000 }, async () => {
  const tab = await open();
  await h.call('handle_dialog', { tab_id: tab, accept: true });
  const r = await h.call('click', { tab_id: tab, selector: '#confirm', trusted: true });
  assert.equal(await js(tab, 'window.answer'), true);
  assert.match(r.dialogs?.[0] || '', /answered OK/);
});

test("a dialog from the user's own browsing is left to them, and calls on that tab fail fast", { skip, timeout: 40000 }, async () => {
  const tab = await open();
  await js(tab, '1'); // Brisktab's engine is in the page
  await sleep(1700); // past the moment after an action, as when the user clicks later
  // The user clicks the button themselves: a real click from outside Brisktab.
  const { targetInfos } = await h.cdp.send('Target.getTargets');
  const target = targetInfos.find((t) => t.type === 'page' && t.url.endsWith(`/dialogs.html?page=${pages}`));
  const { sessionId } = await h.cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  await h.cdp.send('Page.enable', {}, sessionId); // lets the test answer it later, as the user would
  await h.cdp.send('Runtime.evaluate', { expression: "setTimeout(() => document.getElementById('confirm').click(), 0)" }, sessionId);
  await sleep(300);

  const t0 = Date.now();
  let err;
  try {
    await h.call('read_page', { tab_id: tab });
  } catch (e) {
    err = e.message;
  }
  assert.ok(Date.now() - t0 < 3000, `failed fast (${Date.now() - t0} ms), not after a timeout`);
  assert.match(err || '', new RegExp(`Tab ${tab} is showing a confirm dialog from the page: "Delete everything\\?"\\. The page is frozen.*Ask the user`));
  assert.match(await h.call('handle_dialog', { tab_id: tab, accept: true }).then(() => '', (e) => e.message), /is showing a confirm dialog/);

  // The user answers it: Brisktab works on the tab again.
  await h.cdp.send('Page.handleJavaScriptDialog', { accept: true }, sessionId);
  await sleep(200);
  assert.equal(await js(tab, 'window.answer'), true);
  await h.cdp.send('Target.detachFromTarget', { sessionId });
});

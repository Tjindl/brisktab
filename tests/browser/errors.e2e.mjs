/**
 * What the agent is told when Chrome refuses something: each raw Chrome error, produced for real,
 * reaches the agent as what happened and what to do next.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { launchHarness, findChromium } from './harness.mjs';

const skip = findChromium() ? false : 'no Chromium build found (set BRISKTAB_CHROME_BIN)';
let h;
let page;

before(async () => {
  if (skip) return;
  h = await launchHarness();
  page = await h.call('tab_create', { url: h.baseUrl + '/' });
});
after(async () => h?.close());

const failure = async (tool, args) => {
  try {
    await h.call(tool, args);
  } catch (err) {
    return err.message;
  }
  assert.fail(`${tool} should have failed`);
};

/** Run code in the extension's service worker, where the tools run. */
async function inWorker(expression) {
  const { targetInfos } = await h.cdp.send('Target.getTargets');
  const sw = targetInfos.find((t) => t.type === 'service_worker' && t.url.includes(h.extId));
  const { sessionId } = await h.cdp.send('Target.attachToTarget', { targetId: sw.targetId, flatten: true });
  try {
    const r = await h.cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  } finally {
    await h.cdp.send('Target.detachFromTarget', { sessionId });
  }
}

test('a closed tab, inside a batch too, says it is closed and to list the tabs', { skip, timeout: 30000 }, async () => {
  assert.match(await failure('tab_close', { tab_ids: [987654] }), /Tab 987654 isn't open anymore .*tabs_list/);
});

test("a tab showing Chrome's error page says so instead of a frame error", { skip, timeout: 30000 }, async () => {
  const t = await h.call('tab_create', { url: 'about:blank' });
  await failure('navigate', { tab_id: t.tabId, url: 'http://127.0.0.1:9/' });
  assert.match(await failure('read_page', { tab_id: t.tabId }), /Chrome's error page .*failed to load/);
});

test('a blank tab says to open a page first, for every kind of tool', { skip, timeout: 30000 }, async () => {
  const t = await h.call('tab_create', { url: 'about:blank' });
  for (const [tool, extra] of [['read_page', {}], ['execute_js', { code: '1' }], ['click', { x: 5, y: 5 }], ['screenshot', {}]]) {
    assert.match(await failure(tool, { tab_id: t.tabId, ...extra }), /tab is blank \(about:blank\).*navigate first/, tool);
  }
});

test("extension pages are off-limits, said in words the agent can act on", { skip, timeout: 30000 }, async () => {
  const t = await h.call('tab_create', { url: `chrome-extension://${h.extId}/popup/popup.html` });
  // A built-in block rule covers these pages too, but it's Chrome's rule, not the user's.
  assert.match(await failure('read_page', { tab_id: t.tabId }), /Chrome doesn't let extensions read or act on chrome-extension:.*ask the user/);
  assert.match(await failure('execute_js', { tab_id: t.tabId, code: '1' }), /execute_js can't run here/);
});

test('with file access off, a file:// page says which Chrome setting to turn on', { skip, timeout: 30000 }, async () => {
  const file = path.join(h.tmp, 'local.html');
  fs.writeFileSync(file, '<button>Hi</button>');
  // Unpacked test extensions get file access; a Web Store install starts without it.
  await inWorker(`chrome.extension.__real = chrome.extension.isAllowedFileSchemeAccess; chrome.extension.isAllowedFileSchemeAccess = async () => false`);
  try {
    // A file tab the user opened themselves, which Brisktab hasn't touched yet.
    await h.cdp.send('Target.createTarget', { url: 'file://' + file });
    let tab;
    for (let i = 0; i < 50 && !tab; i++) {
      tab = (await h.call('tabs_list', {})).tabs?.find((x) => String(x.url).startsWith('file:'));
      if (!tab) await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(tab, 'the file tab is listed');
    assert.match(await failure('read_page', { tab_id: tab.id }), /Allow access to file URLs/);
    assert.match(await failure('execute_js', { tab_id: tab.id, code: '1' }), /Allow access to file URLs/);
  } finally {
    await inWorker(`chrome.extension.isAllowedFileSchemeAccess = chrome.extension.__real`);
  }
});

test('another debugger on the tab names DevTools and the way around it', { skip, timeout: 30000 }, async () => {
  // A second debugger client from another context, as another extension or DevTools would be.
  await h.extEval(`chrome.debugger.attach({ tabId: ${page.tabId} }, '1.3')`);
  try {
    assert.match(await failure('cdp_command', { tab_id: page.tabId, method: 'Runtime.evaluate', params: { expression: '1' } }), /already using Chrome's debugger on this tab/);
  } finally {
    await h.extEval(`chrome.debugger.detach({ tabId: ${page.tabId} })`);
  }
});

test("a debugger error names the method and Chrome's reason", { skip, timeout: 30000 }, async () => {
  assert.equal(
    await failure('cdp_command', { tab_id: page.tabId, method: 'Nope.nothing' }),
    "Chrome's debugger rejected Nope.nothing: 'Nope.nothing' wasn't found."
  );
});

test('execute_js reports what the code did, without the wrapper', { skip, timeout: 30000 }, async () => {
  const threw = await failure('execute_js', { tab_id: page.tabId, code: 'await Promise.reject(new TypeError("bad"))' });
  assert.equal(threw, 'The code threw TypeError: bad');
  assert.equal(await failure('execute_js', { tab_id: page.tabId, code: 'throw "nope"' }), 'The code threw the value "nope"');
  assert.match(await failure('execute_js', { tab_id: page.tabId, code: 'return (' }), /^The code didn't run: JavaScript syntax error/);

  // A result that can't be sent is not a failure: the code ran, exactly once.
  const r = await h.call('execute_js', { tab_id: page.tabId, code: 'window.__ran = (window.__ran || 0) + 1; return window' });
  assert.equal(r.value, null);
  assert.match(r.note, /The code ran, but its result \(a Window\) can't be sent as JSON/);
  assert.match((await h.call('execute_js', { tab_id: page.tabId, code: '() => 1' })).note, /a function/);
  assert.equal((await h.call('execute_js', { tab_id: page.tabId, code: 'window.__ran' })).value, 1);
});

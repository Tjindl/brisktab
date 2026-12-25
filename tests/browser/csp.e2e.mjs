/**
 * Many real sites (GitHub, Google, banks) forbid compiling strings with their Content-Security-
 * Policy, which execute_js needs in the page. Everything must still work there.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { launchHarness, findChromium } from './harness.mjs';

const skip = findChromium() ? false : 'no Chromium build found (set BRISKTAB_CHROME_BIN)';
let h;
let tab;
before(async () => {
  if (skip) return;
  h = await launchHarness();
  tab = (await h.call('tab_create', { url: h.baseUrl + '/strict-csp.html' })).tabId;
});
after(async () => h?.close());

const js = (code) => h.call('execute_js', { tab_id: tab, code });
const failure = (code) => js(code).then(() => assert.fail('should have failed'), (e) => e.message);

test('execute_js works on a page whose CSP forbids eval: expressions, bodies and awaits', { skip, timeout: 30000 }, async () => {
  assert.equal((await js('document.title')).value, 'Strict CSP');
  await h.call('type_text', { tab_id: tab, target_text: 'Search', text: 'héllo' });
  assert.equal((await js('return document.getElementById("q").value')).value, 'héllo');
  assert.deepEqual((await js('await new Promise((r) => setTimeout(() => r({ n: 1, s: [2] }), 10))')).value, { n: 1, s: [2] });
  assert.equal((await js('undefined')).value, null);
});

test('on such a page, errors and odd results read the same as anywhere else', { skip, timeout: 30000 }, async () => {
  assert.equal(await failure('await Promise.reject(new TypeError("bad"))'), 'The code threw TypeError: bad');
  assert.equal(await failure('throw "nope"'), 'The code threw the value "nope"');
  assert.match(await failure('return ('), /^The code didn't run: JavaScript syntax error/);
  // A runtime SyntaxError is the code's own error, not a reason to run it a second time.
  assert.match(await failure('window.__runs = (window.__runs || 0) + 1; JSON.parse("{")'), /^The code threw SyntaxError/);
  assert.equal((await js('window.__runs')).value, 1);

  const w = await js('window.__w = (window.__w || 0) + 1; return window');
  assert.equal(w.value, null);
  assert.match(w.note, /The code ran, but its result can't be sent as JSON/);
  assert.equal((await js('window.__w')).value, 1, 'ran exactly once');
  assert.match((await js('() => 1')).note, /a function/);
  assert.match((await js('10n')).note, /a BigInt/);
  assert.equal((await js('NaN')).value, null, 'as JSON has it');
});

test("a dialog the code opens on such a page is answered, not left to freeze it", { skip, timeout: 30000 }, async () => {
  const r = await js('confirm("Sure?")');
  assert.equal(r.value, false);
  assert.match(r.dialogs?.[0] || '', /"Sure\?"/);
});

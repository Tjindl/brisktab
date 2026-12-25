/** Large non-English text crosses every hop (agent, bridge, Chrome) unchanged, both ways. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { launchHarness, findChromium } from './harness.mjs';

const skip = findChromium() ? false : 'no Chromium build found (set BRISKTAB_CHROME_BIN)';
let h;
before(async () => {
  if (!skip) h = await launchHarness();
});
after(async () => h?.close());

const UNIT = 'é中🙂ü日本語'; // 2-, 3- and 4-byte UTF-8

test('a large non-English result and large non-English arguments arrive unchanged', { skip, timeout: 60000 }, async () => {
  const t = await h.call('tab_create', { url: h.baseUrl + '/' });
  const r = await h.call('execute_js', { tab_id: t.tabId, code: `${JSON.stringify(UNIT)}.repeat(60000)` });
  assert.equal(r.value.length, UNIT.length * 60000);
  assert.ok(r.value === UNIT.repeat(60000), 'result unchanged');

  const big = UNIT.repeat(40000);
  const back = await h.call('execute_js', { tab_id: t.tabId, code: `const s = ${JSON.stringify(big)}; return s === ${JSON.stringify(UNIT)}.repeat(40000)` });
  assert.equal(back.value, true, 'arguments unchanged');
});

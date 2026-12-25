/**
 * The popup and side panel ask the service worker for their state as they open. If the worker
 * is starting or restarting, that ask can fail: they must retry, and say so if it keeps failing.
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

/** Open an extension page whose first `failures` messages to the worker fail, as during a restart. */
async function openFailing(page, failures) {
  const { targetId } = await h.cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await h.cdp.send('Target.attachToTarget', { targetId, flatten: true });
  await h.cdp.send('Page.enable', {}, sessionId);
  await h.cdp.send(
    'Page.addScriptToEvaluateOnNewDocument',
    {
      source: `(() => {
        let left = ${failures};
        const real = chrome.runtime.sendMessage.bind(chrome.runtime);
        chrome.runtime.sendMessage = (...a) => (left-- > 0 ? Promise.reject(new Error('Could not establish connection. Receiving end does not exist.')) : real(...a));
      })()`,
    },
    sessionId
  );
  await h.cdp.send('Page.navigate', { url: `chrome-extension://${h.extId}/${page}` }, sessionId);
  const text = async () =>
    (await h.cdp.send('Runtime.evaluate', { expression: `document.getElementById('statusText')?.textContent`, returnByValue: true }, sessionId)).result.value;
  return { text, close: () => h.cdp.send('Target.closeTarget', { targetId }) };
}

for (const page of ['popup/popup.html', 'sidepanel/sidepanel.html']) {
  test(`${page} shows the real state even if the worker didn't answer at first`, { skip, timeout: 30000 }, async () => {
    const p = await openFailing(page, 2);
    let status = '';
    for (let i = 0; i < 40 && (!status || status === 'Connecting…'); i++) {
      await sleep(100);
      status = await p.text();
    }
    await p.close();
    assert.notEqual(status, 'Connecting…', 'it retried instead of staying on Connecting…');
  });

  test(`${page} says so when the worker never answers`, { skip, timeout: 30000 }, async () => {
    const p = await openFailing(page, 1000);
    await sleep(3000);
    const status = await p.text();
    await p.close();
    assert.match(status, /Brisktab isn't responding/);
  });
}

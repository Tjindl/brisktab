/**
 * The agent's window is often covered by another app (the user's editor). Chrome then reports
 * the page as hidden: it throttles the page's timers to about one a second, stops producing frames
 * and doesn't answer some input. A minimized window is the same state, and reproducible.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { launchHarness, findChromium } from './harness.mjs';

const skip = findChromium() ? false : 'no Chromium build found (set BRISKTAB_CHROME_BIN)';
let h;
let tabId;
const js = async (code) => (await h.call('execute_js', { tab_id: tabId, code })).value;
const open = (page) => h.call('navigate', { tab_id: tabId, url: `${h.baseUrl}/${page}` });
const timed = async (p) => {
  const t = performance.now();
  const value = await p;
  return { value, ms: performance.now() - t };
};

before(async () => {
  if (skip) return;
  h = await launchHarness();
  // extEval runs in an extension tab, opened on first use. Open it now: opened later, it lands in
  // the hidden window as its front tab, and showing our tab again then draws the page.
  await h.extEval('0');
  ({ tabId } = await h.call('tab_create', { url: `${h.baseUrl}/index.html` }));
  const { targetInfos } = await h.cdp.send('Target.getTargets');
  const page = targetInfos.find((t) => t.type === 'page' && t.url.startsWith(h.baseUrl));
  const { windowId } = await h.cdp.send('Browser.getWindowForTarget', { targetId: page.targetId });
  await h.cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
  await new Promise((r) => setTimeout(r, 1000));
});
after(async () => h?.close());

test('hidden window: the page really is hidden and its timers throttled', { skip }, async () => {
  assert.equal(await js('document.visibilityState'), 'hidden');
  const slept = await js('new Promise((r) => { const t = performance.now(); setTimeout(() => r(performance.now() - t), 16); })');
  assert.ok(slept > 100, `a 16 ms timer took ${Math.round(slept)} ms, so this window isn't throttled and the tests below prove nothing`);
});

test('hidden window: an action still settles in normal time and sees the result', { skip }, async () => {
  await open('index.html');
  const { ms } = await timed(h.call('click', { tab_id: tabId, target_text: 'Load more' }));
  assert.equal(await js('document.querySelectorAll("#results li").length'), 3);
  assert.ok(ms < 450, `click took ${Math.round(ms)} ms`);
});

test('hidden window: the read after navigate waits for content the page fetches after load', { skip }, async () => {
  await open('fetch-render.html');
  const { value } = await timed(h.call('extract_text', { tab_id: tabId }));
  assert.match(value.text, /Loaded from the server/);
});

test('hidden window: trusted typing reaches a rich editor', { skip }, async () => {
  await open('chat.html');
  const { value: res, ms } = await timed(
    h.call('batch_actions', {
      tab_id: tabId,
      trusted: true,
      return_snapshot: 'none',
      actions: [
        { action: 'click', target_text: 'Grace Hopper' },
        { action: 'type', target_text: 'Type a message', text: 'Hello', press_enter: true },
      ],
    })
  );
  assert.equal(res.completedSteps, 2, res.text);
  assert.equal(await js('document.querySelector("#messages").textContent'), '[Grace Hopper] Hello\n');
  assert.ok(ms < 2000, `trusted send took ${Math.round(ms)} ms`);
});

test('hidden window: a screenshot shows the page as it is now, not the last frame Chrome drew', { skip }, async () => {
  // Drawn while its window was in front, then the window was hidden and the page changed.
  // Chrome's tab capture hands back the old frame without an error, so the agent would see its
  // last actions as not having happened.
  const { tabId: tab, windowId } = await h.extEval(
    `chrome.windows.create({ url: 'about:blank', focused: true }).then((w) => ({ tabId: w.tabs[0].id, windowId: w.id }))`
  );
  try {
    await h.call('navigate', { tab_id: tab, url: `${h.baseUrl}/index.html?drawn` });
    const paint = (color) =>
      h.call('execute_js', { tab_id: tab, code: `document.body.innerHTML = ''; document.documentElement.style.background = '${color}'; return document.visibilityState` });
    // The colour at the middle of a screenshot, read back from the image itself.
    const colorOf = async (shot) =>
      h.extEval(`(async () => {
        const bmp = await createImageBitmap(await (await fetch('data:${shot.mimeType};base64,${shot.imageBase64}')).blob());
        const ctx = new OffscreenCanvas(bmp.width, bmp.height).getContext('2d');
        ctx.drawImage(bmp, 0, 0);
        const [r, g, b] = ctx.getImageData(bmp.width >> 1, bmp.height >> 1, 1, 1).data;
        return r > 200 && g < 60 && b < 60 ? 'red' : b > 200 && r < 60 && g < 60 ? 'blue' : 'rgb(' + [r, g, b] + ')';
      })()`);

    assert.equal((await paint('rgb(0, 0, 255)')).value, 'visible');
    assert.equal(await colorOf(await h.call('screenshot', { tab_id: tab })), 'blue');

    await h.extEval(`chrome.windows.update(${windowId}, { state: 'minimized' })`);
    for (let i = 0; i < 30 && (await paint('rgb(0, 0, 255)')).value !== 'hidden'; i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal((await paint('rgb(255, 0, 0)')).value, 'hidden');
    assert.equal(await colorOf(await h.call('screenshot', { tab_id: tab })), 'red');
  } finally {
    await h.extEval(`chrome.windows.remove(${windowId})`).catch(() => {});
  }
});

test('hidden window: a page Chrome never drew fails the screenshot fast, saying why', { skip }, async () => {
  // Loaded after the window was minimized, so there is no frame to capture by any means.
  await open('index.html');
  const t = performance.now();
  await assert.rejects(h.call('screenshot', { tab_id: tabId }), /isn't drawing this window/);
  assert.ok(performance.now() - t < 8000, `took ${Math.round(performance.now() - t)} ms`);
});

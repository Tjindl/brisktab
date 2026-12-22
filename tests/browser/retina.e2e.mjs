/** Screenshots on a 2x display: image pixels must equal CSS pixels so click coordinates line up. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launchHarness, findChromium } from './harness.mjs';

const skip = findChromium() ? false : 'no Chromium build found (set BRISKTAB_CHROME_BIN)';

test('screenshot on a 2x display is downscaled to CSS pixels; region zoom keeps full resolution', { skip }, async () => {
  const h = await launchHarness({ deviceScaleFactor: 2 });
  try {
    const { tabId } = await h.call('tab_create', { url: `${h.baseUrl}/index.html` });
    const dpr = (await h.call('execute_js', { tab_id: tabId, code: 'devicePixelRatio' })).value;
    assert.equal(dpr, 2);
    const cssW = (await h.call('execute_js', { tab_id: tabId, code: 'innerWidth' })).value;
    const shot = await h.call('screenshot', { tab_id: tabId });
    assert.equal(shot.width, cssW);
    const zoom = await h.call('screenshot', { tab_id: tabId, region: [10, 10, 110, 60] });
    assert.equal(zoom.width, 200);
    assert.equal(zoom.height, 100);
    assert.equal(zoom.zoom, 2);
  } finally {
    await h.close();
  }
});

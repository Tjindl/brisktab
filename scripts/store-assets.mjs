#!/usr/bin/env node
/**
 * Generates Chrome Web Store images into store/ from the real extension UI during a real task
 * (not mockups), plus the site's social preview image:
 *   store/screenshot-1-activity.png  1280x800  page + side panel after the agent sends a message
 *   store/screenshot-2-approval.png  1280x800  page + side panel asking before a click
 *   store/screenshot-3-settings.png  1280x800  page + side panel settings
 *   store/promo-small.png            440x280   small promo tile
 *   site/assets/og.png               1200x630  link preview for the website
 * Needs the same Chromium as the browser tests (see tests/browser/harness.mjs).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchHarness } from '../tests/browser/harness.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'store');
fs.mkdirSync(outDir, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const icon = `data:image/png;base64,${fs.readFileSync(path.join(root, 'extension/icons/icon-128.png')).toString('base64')}`;

// Serve the demo page as http://chat.example.com/ so no 127.0.0.1:port shows in the UI. A single
// --disable-features flag, because a second one would replace the harness's own.
const h = await launchHarness({
  extraArgs: (port) => [
    `--host-resolver-rules=MAP chat.example.com:80 127.0.0.1:${port}`,
    '--disable-features=DisableLoadExtensionCommandLineSwitch,HttpsUpgrades,HttpsFirstBalancedModeAutoEnable',
  ],
});

/** Change settings the way the popup does; throw if the extension didn't accept it. */
async function settings(patch) {
  const r = await h.extEval(`chrome.runtime.sendMessage({ type: 'bt_update_settings', patch: ${JSON.stringify(patch)} })`);
  if (!r?.ok) throw new Error(`Settings update refused: ${JSON.stringify(r)}`);
}

async function target(url, width, height, existingTargetId) {
  const targetId = existingTargetId || (await h.cdp.send('Target.createTarget', { url: 'about:blank' })).targetId;
  const { sessionId } = await h.cdp.send('Target.attachToTarget', { targetId, flatten: true });
  await h.cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }, sessionId);
  await h.cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] }, sessionId);
  if (url) await h.cdp.send('Page.navigate', { url }, sessionId);
  await sleep(500);
  const ev = (expression) => h.cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
  const png = async () => (await h.cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId)).data;
  return { targetId, sessionId, ev, png, close: () => h.cdp.send('Target.closeTarget', { targetId }) };
}

/** Lay a page shot and a side panel shot side by side, the way Chrome shows them. */
async function compose(file, pagePng, panelPng, url) {
  const html = `<!doctype html><body style="margin:0;width:1280px;height:800px;background:#dfe1e8;font:13px system-ui;overflow:hidden">
    <div style="height:40px;display:flex;align-items:center;gap:8px;padding:0 14px;background:#eceef5;border-bottom:1px solid #d0d3de">
      <span style="width:11px;height:11px;border-radius:50%;background:#ff5f57"></span><span style="width:11px;height:11px;border-radius:50%;background:#febc2e"></span><span style="width:11px;height:11px;border-radius:50%;background:#28c840"></span>
      <div style="margin-left:14px;flex:1;max-width:620px;background:#fff;border-radius:7px;padding:5px 12px;color:#555">${url}</div>
      <img src="${icon}" width="20" height="20" style="margin-left:auto;border-radius:5px">
    </div>
    <div style="display:flex;height:760px">
      <img src="data:image/png;base64,${pagePng}" width="880" height="760" style="display:block">
      <img src="data:image/png;base64,${panelPng}" width="400" height="760" style="display:block;border-left:1px solid #d0d3de">
    </div></body>`;
  const t = await target('about:blank', 1280, 800);
  await t.ev(`document.open(); document.write(${JSON.stringify(html)}); document.close(); new Promise(r => setTimeout(r, 300))`);
  fs.writeFileSync(file, Buffer.from(await t.png(), 'base64'));
  await t.close();
}

async function card(file, width, height, html) {
  const t = await target('about:blank', width, height);
  await t.ev(`document.open(); document.write(${JSON.stringify(html)}); document.close(); new Promise(r => setTimeout(r, 300))`);
  fs.writeFileSync(file, Buffer.from(await t.png(), 'base64'));
  await t.close();
}

try {
  const chatUrl = 'http://chat.example.com/store-chat.html';
  const { tabId } = await h.call('tab_create', { url: chatUrl });
  const panel = await target(`chrome-extension://${h.extId}/sidepanel/sidepanel.html`, 400, 760);

  // 1. A real task: open a chat and send a message, then show the activity.
  await h.call('read_page', { tab_id: tabId });
  await h.call('batch_actions', {
    tab_id: tabId,
    trusted: true,
    return_snapshot: 'none',
    actions: [
      { action: 'click', target_text: 'Grace Hopper' },
      { action: 'type', target_text: 'Type a message', text: 'It passed! Shipping 1.4 tonight.\nCoffee tomorrow at 10?', press_enter: true },
    ],
  });
  // Photograph the agent's own tab, so the page shows what the agent really did. Attach only
  // now: a second DevTools client on the tab during the task would interfere with trusted input.
  const { targetInfos } = await h.cdp.send('Target.getTargets');
  const agentTarget = targetInfos.find((t) => t.type === 'page' && t.url === chatUrl);
  const page = await target(null, 880, 760, agentTarget.targetId);
  const sent = await page.ev(`document.getElementById('messages').textContent`);
  if (!sent.result.value.includes('It passed!')) throw new Error('The demo message was not sent; refusing to screenshot a failed task');
  await sleep(600);
  await compose(path.join(outDir, 'screenshot-1-activity.png'), await page.png(), await panel.png(), 'chat.example.com');

  // 2. An approval: "Only read" mode asks before a click.
  await settings({ permissionMode: 'strict' });
  const ask = h.call('click', { tab_id: tabId, target_text: 'Ada Lovelace' }).catch(() => {});
  await sleep(700);
  await compose(path.join(outDir, 'screenshot-2-approval.png'), await page.png(), await panel.png(), 'chat.example.com');
  await panel.ev(`document.querySelector('[data-decision=deny]')?.click()`);
  await ask;
  await settings({ permissionMode: 'autopilot', trustedDomains: ['github.com', 'localhost'], blockedDomains: ['bank.example.com'] });

  // 3. Settings.
  await panel.ev(`document.getElementById('btnOpenSettings').click()`);
  await sleep(500);
  await compose(path.join(outDir, 'screenshot-3-settings.png'), await page.png(), await panel.png(), 'chat.example.com');

  // Promo tile and link preview: the logo, the name and one plain sentence.
  const brand = (w, h2, title, line) => `<!doctype html><body style="margin:0;width:${w}px;height:${h2}px;background:#131936;color:#eceefa;font-family:system-ui;display:flex;flex-direction:column;justify-content:center;padding:0 ${Math.round(w * 0.08)}px;box-sizing:border-box;overflow:hidden">
    <div style="display:flex;align-items:center;gap:${Math.round(w * 0.025)}px"><img src="${icon}" width="${Math.round(h2 * 0.26)}" height="${Math.round(h2 * 0.26)}" style="border-radius:${Math.round(h2 * 0.06)}px"><span style="font-size:${title}px;font-weight:720;letter-spacing:-0.03em">Brisktab</span></div>
    <div style="margin-top:${Math.round(h2 * 0.07)}px;font-size:${line}px;line-height:1.3;color:#c3c8ee;max-width:${Math.round(w * 0.84)}px">Let your AI agent use the Chrome you're already signed into.</div></body>`;
  await card(path.join(outDir, 'promo-small.png'), 440, 280, brand(440, 280, 40, 19));
  await card(path.join(root, 'site', 'assets', 'og.png'), 1200, 630, brand(1200, 630, 96, 44));

  await panel.close();
  console.log(`Wrote ${fs.readdirSync(outDir).join(', ')} and site/assets/og.png`);
} finally {
  await h.close();
}

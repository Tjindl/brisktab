/**
 * Real-browser harness: launches Chromium with the unpacked extension, wires it to an
 * in-process BridgeDaemon, and exposes `call(tool, args)` exactly as an MCP session sees it.
 *
 * Uses only Node built-ins (Node 22+ global WebSocket for CDP). Chromium is located via
 * $BRISKTAB_CHROME_BIN or the newest Playwright "Chrome for Testing" install (branded Google Chrome
 * ignores --load-extension since v137, so a Chromium/CfT build is required).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { BridgeDaemon } from '../../server/bridge-daemon.mjs';
import { BrisktabMcpServer, BridgeIpcClient } from '../../server/mcp-server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const EXT_DIR = path.join(ROOT, 'extension');
const FIXTURES = path.join(ROOT, 'tests/browser/fixtures');

export function findChromium() {
  if (process.env.BRISKTAB_CHROME_BIN) return process.env.BRISKTAB_CHROME_BIN;
  const base = path.join(os.homedir(), 'Library/Caches/ms-playwright');
  const linuxBase = path.join(os.homedir(), '.cache/ms-playwright');
  for (const dir of [base, linuxBase]) {
    if (!fs.existsSync(dir)) continue;
    const builds = fs
      .readdirSync(dir)
      .filter((d) => /^chromium-\d+$/.test(d))
      .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]));
    for (const b of builds) {
      const candidates = [
        path.join(dir, b, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
        path.join(dir, b, 'chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
        path.join(dir, b, 'chrome-linux/chrome'),
        path.join(dir, b, 'chrome-linux64/chrome'),
      ];
      const hit = candidates.find((c) => fs.existsSync(c));
      if (hit) return hit;
    }
  }
  return null;
}

export class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.seq = 0;
    this.pending = new Map();
    this.ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      const p = msg.id && this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result);
    };
    this.ready = new Promise((res, rej) => {
      this.ws.onopen = res;
      this.ws.onerror = rej;
    });
  }
  async send(method, params = {}, sessionId) {
    await this.ready;
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }
  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function serveFixtures() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/api/slow') {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      }, Number(url.searchParams.get('ms') || 300));
      return;
    }
    if (url.pathname === '/big.html') {
      let rows = '';
      for (let i = 0; i < 4000; i++) {
        rows += `<tr><td>${i}</td><td><a href="/item/${i}">Item ${i}</a></td><td><button>Buy ${i}</button></td><td>Description for row ${i}</td></tr>`;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><title>Big</title><h1>Big table</h1><input placeholder="Filter"><table>${rows}</table>`);
      return;
    }
    if (url.pathname === '/api/stream') {
      // Headers + first chunk now, body ends later: fetch() must resolve before the stream ends.
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write('first chunk\n');
      setTimeout(() => res.end('done\n'), Number(url.searchParams.get('ms') || 1500));
      return;
    }
    if (url.pathname === '/download') {
      const name = url.searchParams.get('name') || 'report.csv';
      const body = 'id,total\n1,42\n';
      // Delay lets tests exercise waiting on an in-progress download.
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'text/csv', 'Content-Disposition': `attachment; filename="${name}"` });
        res.end(body);
      }, Number(url.searchParams.get('ms') || 0));
      return;
    }
    if (url.pathname === '/redirect') {
      res.writeHead(302, { Location: url.searchParams.get('to') || '/' });
      res.end();
      return;
    }
    if (url.pathname === '/api/fail') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end('{"error":"boom"}');
      return;
    }
    if (req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(`<!doctype html><title>Posted</title><h1 id="posted">Posted</h1><pre>${body}</pre>`);
      });
      return;
    }
    const file = path.join(FIXTURES, url.pathname === '/' ? 'index.html' : url.pathname);
    if (!file.startsWith(FIXTURES) || !fs.existsSync(file)) {
      res.writeHead(404);
      res.end('nope');
      return;
    }
    res.writeHead(200, { 'Content-Type': file.endsWith('.html') ? 'text/html' : 'application/octet-stream' });
    res.end(fs.readFileSync(file));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

/**
 * @param {object} opts
 * @param {boolean} [opts.grantOptional] Load a copy of the extension with its optional permissions
 *   (history, bookmarks, downloads) already granted. Tests can't click Chrome's permission dialog.
 * @param {(fixturePort: number) => string[]} [opts.extraArgs] More Chromium flags, given the fixture
 *   server's port (used by scripts/store-assets.mjs to serve fixtures under a real-looking host).
 */
export async function launchHarness({ headless = true, deviceScaleFactor = 0, grantOptional = false, extraArgs = () => [] } = {}) {
  const chromeBin = findChromium();
  if (!chromeBin) throw new Error('No Chromium found. Set BRISKTAB_CHROME_BIN or run `npx playwright install chromium`.');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-browser-'));
  let extDir = EXT_DIR;
  if (grantOptional) {
    extDir = path.join(tmp, 'extension');
    fs.cpSync(EXT_DIR, extDir, { recursive: true });
    const mf = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8'));
    mf.permissions.push(...(mf.optional_permissions || []));
    delete mf.optional_permissions;
    fs.writeFileSync(path.join(extDir, 'manifest.json'), JSON.stringify(mf));
  }
  const downloadDir = path.join(tmp, 'downloads');
  fs.mkdirSync(downloadDir);
  const token = 'harness-token-' + Math.random().toString(36).slice(2);
  const daemon = new BridgeDaemon({ ipcPath: path.join(tmp, 'b.sock'), wsHost: '127.0.0.1', wsPort: 0, token, queueWaitMs: 8000 });
  const { wsPort } = await daemon.start();
  const fixtures = await serveFixtures();
  const baseUrl = `http://127.0.0.1:${fixtures.address().port}`;

  const userDataDir = path.join(tmp, 'profile');
  const chrome = spawn(
    chromeBin,
    [
      ...(headless ? ['--headless=new'] : []),
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      `--disable-extensions-except=${extDir}`,
      `--load-extension=${extDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-features=DisableLoadExtensionCommandLineSwitch',
      '--window-size=1280,800',
      ...extraArgs(fixtures.address().port),
      ...(deviceScaleFactor ? [`--force-device-scale-factor=${deviceScaleFactor}`] : []),
      'about:blank',
    ],
    // Its own process group, so stopping it stops its helpers too (below).
    { stdio: ['ignore', 'ignore', 'pipe'], detached: process.platform !== 'win32' }
  );
  // Killing only the browser process leaves its helpers (zygote, renderers, GPU) alive for a
  // moment, still writing the profile while it's deleted (ENOTEMPTY). Kill the whole group.
  const killChrome = () => {
    try {
      if (process.platform !== 'win32') return process.kill(-chrome.pid, 'SIGKILL');
    } catch {}
    chrome.kill('SIGKILL');
  };
  // Chromium's last words, for when it won't start (a CI machine can't be looked at afterwards).
  let chromeSaid = '';
  chrome.stderr.on('data', (d) => (chromeSaid = (chromeSaid + d).slice(-3000)));
  let cdp = null;
  let extId = null;
  let extPage;
  // A start that fails must stop what it started, or the test file never exits.
  const abandon = async (err) => {
    killChrome();
    cdp?.close();
    fixtures.close();
    await daemon.stop().catch(() => {});
    await sleep(300);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    err.message += chromeSaid.trim() ? `. Chromium said:\n${chromeSaid.trim()}` : ' (Chromium printed nothing)';
    return err;
  };
  try {
    const portFile = path.join(userDataDir, 'DevToolsActivePort');
    const deadline = Date.now() + 15000;
    while (!fs.existsSync(portFile) || fs.readFileSync(portFile, 'utf8').split('\n').length < 2) {
      if (chrome.exitCode !== null || chrome.signalCode) throw new Error(`Chromium exited (${chrome.exitCode ?? chrome.signalCode}) before it started`);
      if (Date.now() > deadline) throw new Error('Chromium did not start');
      await sleep(50);
    }
    const [port, wsPath] = fs.readFileSync(portFile, 'utf8').trim().split('\n');
    cdp = new Cdp(`ws://127.0.0.1:${port}${wsPath}`);
    // Never let test downloads land in the real ~/Downloads.
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDir });

    // Find the extension service worker to learn the extension id.
    while (!extId) {
      if (Date.now() > deadline) throw new Error('Extension service worker not found');
      const { targetInfos } = await cdp.send('Target.getTargets');
      const sw = targetInfos.find((t) => t.type === 'service_worker' && t.url.includes('background/service-worker.js'));
      if (sw) extId = new URL(sw.url).host;
      else await sleep(100);
    }

    // Configure the bridge token through the real UI message path.
    extPage = async (pagePath) => {
      const { targetId } = await cdp.send('Target.createTarget', { url: `chrome-extension://${extId}/${pagePath}` });
      const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
      await sleep(300);
      return { targetId, sessionId };
    };
    const cfg = await extPage('popup/popup.html');
    await cdp.send(
      'Runtime.evaluate',
      {
        expression: `chrome.runtime.sendMessage({type:'bt_update_settings',patch:{token:${JSON.stringify(token)},wsPort:${wsPort},preferNative:false,showActiveBanner:false}})`,
        awaitPromise: true,
      },
      cfg.sessionId
    );
    await cdp.send('Target.closeTarget', { targetId: cfg.targetId });

    while (daemon.extensions.size === 0) {
      if (Date.now() > deadline) throw new Error('Extension never connected to daemon');
      await sleep(50);
    }

  } catch (err) {
    throw await abandon(err);
  }

  const client = new BridgeIpcClient({ ipcPath: daemon.ipcPath, autoStartDaemon: false });
  await client.ensureConnected();
  // Route calls through the MCP server so Node-side steps (file reads, GIF saving) run too.
  const mcp = new BrisktabMcpServer({ bridgeClient: client });

  return {
    baseUrl,
    cdp,
    daemon,
    extId,
    extPage,
    call: (tool, args = {}) => mcp.runTool(tool, args),
    client,
    tmp,
    downloadDir,
    /** Run code in an extension page (chrome.* available) and return its value. */
    async extEval(expression) {
      if (!this._ext) this._ext = await extPage('popup/popup.html');
      const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, this._ext.sessionId);
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    },
    /** Screenshot an arbitrary target (used for UI design review). */
    async capturePage(sessionId, file, { width = 400, height = 760 } = {}) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: false }, sessionId);
      await sleep(250);
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
      fs.writeFileSync(file, Buffer.from(data, 'base64'));
    },
    async close() {
      await client.close().catch(() => {});
      cdp.close();
      const exited = chrome.exitCode !== null || chrome.signalCode !== null ? null : new Promise((r) => chrome.once('exit', r));
      killChrome();
      fixtures.close();
      await daemon.stop().catch(() => {});
      // Chromium's helper processes can still be writing the profile for a moment after it dies
      // (seen as ENOTEMPTY): wait for the exit, then let rmSync retry.
      await Promise.race([exited, sleep(3000)]);
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}

/**
 * The browser-control tools under test. Each start() opens a fresh Chrome for Testing profile
 * (never your own Chrome, so no personal tabs, cookies or history can show up in results) and
 * returns how to start that tool's MCP server.
 *
 * Competitors are not dependencies of Brisktab. Point at local copies with:
 *   BENCH_DEVTOOLS_MCP   path to chrome-devtools-mcp's build/src/bin/chrome-devtools-mcp.js
 *   BENCH_PLAYWRIGHT_MCP path to @playwright/mcp's cli.js
 *   BENCH_PLAYWRIGHT_EXT path to the unpacked Playwright Extension (id mmlmfjhmonkocbjadbfplnigmagldckm)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Cdp, findChromium, launchHarness } from '../tests/browser/harness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGE_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const need = (name) => {
  const v = process.env[name];
  if (!v || !fs.existsSync(v)) throw new Error(`Set ${name} to an existing path (see bench/backends.mjs).`);
  return v;
};
const WINDOW = ['--window-size=1280,800', '--no-first-run', '--no-default-browser-check'];

/** Starts Chrome for Testing (optionally with one unpacked extension) and returns its CDP connection. */
async function launchChrome(extDir) {
  const chromeBin = findChromium();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-chrome-'));
  const userDataDir = path.join(tmp, 'profile');
  const proc = spawn(
    chromeBin,
    [
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      ...(extDir
        ? [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`, '--disable-features=DisableLoadExtensionCommandLineSwitch']
        : []),
      ...WINDOW,
      'about:blank',
    ],
    { stdio: 'ignore' }
  );
  const portFile = path.join(userDataDir, 'DevToolsActivePort');
  const deadline = Date.now() + 15000;
  while (!fs.existsSync(portFile) || fs.readFileSync(portFile, 'utf8').split('\n').length < 2) {
    if (Date.now() > deadline) throw new Error('Chrome did not start');
    await sleep(50);
  }
  const [port, wsPath] = fs.readFileSync(portFile, 'utf8').trim().split('\n');
  const cdp = new Cdp(`ws://127.0.0.1:${port}${wsPath}`);
  const workDir = path.join(tmp, 'work');
  fs.mkdirSync(workDir);
  return {
    chromeBin,
    userDataDir,
    workDir,
    cdp,
    browserUrl: `http://127.0.0.1:${port}`,
    async stop() {
      cdp.close();
      proc.kill('SIGKILL');
      await sleep(300);
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

export const BACKENDS = {
  brisktab: {
    label: `Brisktab ${PACKAGE_VERSION}`,
    async start() {
      const h = await launchHarness({ headless: false });
      return {
        mcp: { command: process.execPath, args: [path.join(ROOT, 'bin/brisktab-mcp.mjs')], env: { BRISKTAB_IPC: h.daemon.ipcPath } },
        cdp: h.cdp,
        async stop() {
          // The harness deletes its profile right after SIGKILL; Chrome can still be writing to it.
          try {
            await h.close();
          } catch (e) {
            if (e.code !== 'ENOTEMPTY') throw e;
            await sleep(500);
            fs.rmSync(e.path, { recursive: true, force: true });
          }
        },
      };
    },
  },

  devtools: {
    label: 'Chrome DevTools MCP 1.12.0',
    async start() {
      const entry = need('BENCH_DEVTOOLS_MCP');
      // Attach to a running Chrome over remote debugging, the way Antigravity's /browser attaches
      // to yours, rather than letting the server launch a browser of its own.
      const chrome = await launchChrome();
      return {
        mcp: {
          command: process.execPath,
          args: [entry, '--browserUrl', chrome.browserUrl, '--no-usage-statistics', '--no-performance-crux'],
          env: {},
          cwd: chrome.workDir,
        },
        cdp: chrome.cdp,
        stop: () => chrome.stop(),
      };
    },
  },

  playwright: {
    label: 'Playwright MCP 0.0.88 + Playwright Extension 0.7.0',
    async start() {
      const cli = need('BENCH_PLAYWRIGHT_MCP');
      const ext = need('BENCH_PLAYWRIGHT_EXT');
      const chrome = await launchChrome(ext);
      // The extension accepts a connection without a click when the MCP server sends the token
      // stored in the extension's own localStorage; this is its documented "token" mode.
      const token = 'bench-' + Math.random().toString(36).slice(2);
      const { targetId } = await chrome.cdp.send('Target.createTarget', { url: 'chrome-extension://mmlmfjhmonkocbjadbfplnigmagldckm/manage.html' });
      const { sessionId } = await chrome.cdp.send('Target.attachToTarget', { targetId, flatten: true });
      await sleep(500);
      await chrome.cdp.send('Runtime.evaluate', { expression: `localStorage.setItem('auth-token', ${JSON.stringify(token)})` }, sessionId);
      await chrome.cdp.send('Target.closeTarget', { targetId });
      const endpoint = `extension://chromium/Default?executablePath=${encodeURIComponent(chrome.chromeBin)}&userDataDir=${encodeURIComponent(chrome.userDataDir)}`;
      return {
        // Run from a temp folder: Playwright MCP writes snapshot files into its working directory.
        mcp: { command: process.execPath, args: [cli, '--cdp-endpoint', endpoint], env: { PLAYWRIGHT_MCP_EXTENSION_TOKEN: token }, cwd: chrome.workDir },
        cdp: chrome.cdp,
        stop: () => chrome.stop(),
      };
    },
  },
};

/**
 * Reads window.__ev from the open page whose URL contains `urlPart`, over the browser's own CDP
 * connection (not through the tool under test).
 */
export async function pageEvents(cdp, urlPart) {
  const { targetInfos } = await cdp.send('Target.getTargets');
  const t = targetInfos.find((x) => x.type === 'page' && x.url.includes(urlPart));
  if (!t) return [];
  cdp._sessions ??= new Map();
  let sessionId = cdp._sessions.get(t.targetId);
  if (!sessionId) {
    ({ sessionId } = await cdp.send('Target.attachToTarget', { targetId: t.targetId, flatten: true }));
    cdp._sessions.set(t.targetId, sessionId);
  }
  const r = await cdp.send('Runtime.evaluate', { expression: 'JSON.stringify(window.__ev || [])', returnByValue: true }, sessionId);
  return JSON.parse(r.result.value || '[]');
}

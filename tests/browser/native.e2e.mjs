/**
 * The no-token path a new user gets from `npx brisktab setup`: the extension has no token,
 * setup registers the native messaging host, and Chrome starts the bridge for the extension.
 * The host is registered after Chrome is already running, as when someone adds the
 * extension first and runs setup second, so this also shows whether a restart is needed.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findChromium, Cdp } from './harness.mjs';
import { BrisktabMcpServer, BridgeIpcClient } from '../../server/mcp-server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const skip =
  process.platform === 'win32'
    ? 'native messaging setup is not automated on Windows'
    : findChromium()
      ? false
      : 'no Chromium build found (set BRISKTAB_CHROME_BIN)';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const freePort = () =>
  new Promise((resolve) => {
    const srv = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });

async function health(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(500) });
    return await res.json();
  } catch {
    return null;
  }
}

test('a store-style install connects through native messaging, with no token and no restart', { skip, timeout: 90000 }, async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bt-native-')));
  const port = await freePort();
  // Chrome passes its environment to the host it starts, so the whole chain (host, bridge)
  // uses this throwaway config and port, never the real ~/.brisktab or port 19229.
  const env = { ...process.env, BRISKTAB_HOME: path.join(tmp, 'bt'), BRISKTAB_PORT: String(port), HOME: path.join(tmp, 'home') };
  delete env.BRISKTAB_TOKEN;
  delete env.BRISKTAB_IPC;
  const profile = path.join(tmp, 'profile');
  let chrome;
  let daemonPid;
  let client;

  try {
    chrome = spawn(
      findChromium(),
      [
        '--headless=new',
        '--remote-debugging-port=0',
        `--user-data-dir=${profile}`,
        `--disable-extensions-except=${path.join(ROOT, 'extension')}`,
        `--load-extension=${path.join(ROOT, 'extension')}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-features=DisableLoadExtensionCommandLineSwitch',
        // With a throwaway HOME there's no login keychain, and on macOS Chromium's network
        // service can wait on it indefinitely: page loads then never start.
        '--use-mock-keychain',
        'about:blank',
      ],
      // Opened from the Dock, Chrome has only the system PATH: no Homebrew or nvm Node.
      { stdio: 'ignore', env: { ...env, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' } }
    );
    const portFile = path.join(profile, 'DevToolsActivePort');
    const deadline = Date.now() + 15000;
    while (!fs.existsSync(portFile) || fs.readFileSync(portFile, 'utf8').split('\n').length < 2) {
      if (Date.now() > deadline) throw new Error('Chromium did not start');
      await sleep(50);
    }
    const [cdpPort, wsPath] = fs.readFileSync(portFile, 'utf8').trim().split('\n');
    const cdp = new Cdp(`ws://127.0.0.1:${cdpPort}${wsPath}`);
    let extId = null;
    while (!extId) {
      if (Date.now() > deadline) throw new Error('Extension service worker not found');
      const { targetInfos } = await cdp.send('Target.getTargets');
      const sw = targetInfos.find((t) => t.type === 'service_worker' && t.url.includes('background/service-worker.js'));
      if (sw) extId = new URL(sw.url).host;
      else await sleep(100);
    }

    // Before setup: nothing to connect to.
    await sleep(2000);
    assert.equal(await health(port), null, 'no bridge before setup');

    // Run setup as a new user would, but for this unpacked copy's ID. Setup writes the host
    // manifest into each installed browser's folder; Chromium with --user-data-dir reads it
    // from that folder, so copy it there.
    const fakeChrome =
      process.platform === 'darwin'
        ? path.join(env.HOME, 'Library', 'Application Support', 'Google', 'Chrome')
        : path.join(env.HOME, '.config', 'google-chrome');
    fs.mkdirSync(fakeChrome, { recursive: true });
    const setup = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'brisktab-setup.mjs'), 'setup', '--no-agents', '--extension-id', extId], {
      env,
      encoding: 'utf8',
    });
    assert.equal(setup.status, 0, setup.stderr);
    fs.mkdirSync(path.join(profile, 'NativeMessagingHosts'), { recursive: true });
    fs.copyFileSync(
      path.join(fakeChrome, 'NativeMessagingHosts', 'com.brisktab.bridge.json'),
      path.join(profile, 'NativeMessagingHosts', 'com.brisktab.bridge.json')
    );
    const registeredAt = Date.now();

    // The extension retries on its own (backoff up to 15 s); Chrome starts the host, and
    // the host starts the bridge.
    let status = null;
    while (Date.now() - registeredAt < 30000) {
      status = await health(port);
      if (status?.connectedExtensionCount > 0) break;
      await sleep(250);
    }
    daemonPid = status?.pid;
    assert.ok(status?.connectedExtensionCount > 0, 'extension connected without a restart');
    assert.equal(status.extensions[0].transport, 'native');
    console.log(`connected ${Date.now() - registeredAt} ms after setup, over native messaging`);

    // And an agent can use the browser through that bridge.
    client = new BridgeIpcClient({ ipcPath: status.ipcPath, autoStartDaemon: false });
    await client.ensureConnected();
    const mcp = new BrisktabMcpServer({ bridgeClient: client });
    const tabs = await mcp.runTool('tabs_list', {});
    assert.ok(JSON.stringify(tabs).includes('about:blank'), JSON.stringify(tabs));

    // Chrome caps a message from a native host at 1 MB, so a big upload must still arrive whole.
    const page = http.createServer((_req, res) => res.end('<!doctype html><input type="file" id="f">')).listen(0, '127.0.0.1');
    await new Promise((r) => page.once('listening', r));
    try {
      const big = path.join(tmp, 'big.bin');
      fs.writeFileSync(big, Buffer.alloc(2 * 1024 * 1024, 7));
      await mcp.runTool('navigate', { url: `http://127.0.0.1:${page.address().port}/` });
      const up = await mcp.runTool('upload_file', { paths: [big], selector: '#f' });
      assert.ok(up, 'upload returned');
      const size = await mcp.runTool('execute_js', { code: "return document.getElementById('f').files[0]?.size" });
      assert.equal(JSON.stringify(size).includes(String(2 * 1024 * 1024)), true, JSON.stringify(size));
      // Non-English text through the native host, both ways, in chunks that split characters.
      const unit = 'é中🙂ü日本語';
      const text = await mcp.runTool('execute_js', { code: `const s = ${JSON.stringify(unit.repeat(20000))}; return s + s` });
      assert.ok(text.value === unit.repeat(40000), 'non-English text arrived unchanged over native messaging');
    } finally {
      page.close();
    }

    // A page that can't load is an error that says why, not a success with Chrome's error page.
    const closed = await freePort();
    await assert.rejects(mcp.runTool('navigate', { url: `http://127.0.0.1:${closed}/` }), /Couldn't load .*ERR_CONNECTION_REFUSED/);
    cdp.close();
  } finally {
    await client?.close().catch(() => {});
    chrome?.kill('SIGKILL');
    // The bridge was started (detached) by the host Chrome launched; stop it by its pid.
    if (Number.isInteger(daemonPid)) {
      try {
        process.kill(daemonPid, 'SIGTERM');
      } catch {}
    }
    await sleep(300);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

/**
 * A Web Store update reaches a running Brisktab. Chrome installs an update only once the
 * extension stops running, and Brisktab's heartbeat keeps it running for as long as Chrome is
 * open, so before 1.7.2 an update waited for Chrome to restart: users stayed on the version
 * they first installed. Here Chrome installs this checkout's extension from an update server,
 * as it does from the store, then that server offers a newer version while an agent call runs.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findChromium, Cdp } from './harness.mjs';
import { BridgeIpcClient } from '../../server/mcp-server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const skip =
  process.platform !== 'darwin'
    ? "installs through the profile's External Extensions folder: checked on macOS only"
    : !findChromium()
      ? 'no Chromium build found (set BRISKTAB_CHROME_BIN)'
      : !fs.existsSync('/usr/bin/zip')
        ? 'no zip command'
        : false;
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

/** A CRX3 package, signed as the store signs one: what Chrome downloads from an update server. */
function packCrx({ dir, key, out }) {
  const zipFile = `${out}.zip`;
  const z = spawnSync('/usr/bin/zip', ['-qr', zipFile, '.'], { cwd: dir });
  assert.equal(z.status, 0, 'zip failed');
  const zip = fs.readFileSync(zipFile);
  const pub = key.publicKey.export({ type: 'spki', format: 'der' });
  const varint = (n) => {
    const bytes = [];
    for (; n > 127; n >>>= 7) bytes.push((n & 127) | 128);
    return Buffer.from([...bytes, n]);
  };
  const field = (num, bytes) => Buffer.concat([varint((num << 3) | 2), varint(bytes.length), bytes]);
  const signedHeader = field(1, crypto.createHash('sha256').update(pub).digest().subarray(0, 16));
  const len = Buffer.alloc(4);
  len.writeUInt32LE(signedHeader.length);
  const signature = crypto.sign('sha256', Buffer.concat([Buffer.from('CRX3 SignedData\x00', 'latin1'), len, signedHeader, zip]), key.privateKey);
  const header = Buffer.concat([field(2, Buffer.concat([field(1, pub), field(2, signature)])), field(10000, signedHeader)]);
  const lead = Buffer.alloc(12);
  lead.write('Cr24', 0, 'latin1');
  lead.writeUInt32LE(3, 4);
  lead.writeUInt32LE(header.length, 8);
  fs.writeFileSync(out, Buffer.concat([lead, header, zip]));
}

test('a Web Store update installs while Brisktab is connected, without cutting off a call in progress', { skip, timeout: 120000 }, async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bt-update-')));
  const port = await freePort();
  const env = { ...process.env, BRISKTAB_HOME: path.join(tmp, 'bt'), BRISKTAB_PORT: String(port), HOME: path.join(tmp, 'home') };
  delete env.BRISKTAB_TOKEN;
  delete env.BRISKTAB_IPC;
  const profile = path.join(tmp, 'profile');
  let chrome, cdp, client, daemonPid, server;

  try {
    // The extension's ID comes from the key it is signed with.
    const key = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pub = key.publicKey.export({ type: 'spki', format: 'der' });
    const extId = [...crypto.createHash('sha256').update(pub).digest().subarray(0, 16).toString('hex')]
      .map((c) => String.fromCharCode(97 + parseInt(c, 16)))
      .join('');

    let offered = '9.0.0';
    server = http.createServer((req, res) => {
      if (req.url.startsWith('/update.xml')) {
        res.writeHead(200, { 'content-type': 'text/xml' });
        res.end(
          `<?xml version='1.0' encoding='UTF-8'?><gupdate xmlns='http://www.google.com/update2/response' protocol='2.0'>` +
            `<app appid='${extId}'><updatecheck codebase='http://127.0.0.1:${server.address().port}/${offered}.crx' version='${offered}'/></app></gupdate>`
        );
      } else if (req.url === '/page') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<!doctype html><title>A page</title><p>A page the agent works on.</p>');
      } else if (/^\/9\.0\.[01]\.crx$/.test(req.url)) {
        res.writeHead(200, { 'content-type': 'application/x-chrome-extension' });
        res.end(fs.readFileSync(path.join(tmp, req.url.slice(1))));
      } else res.writeHead(404).end();
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const updateUrl = `http://127.0.0.1:${server.address().port}/update.xml`;
    for (const version of ['9.0.0', '9.0.1']) {
      const dir = path.join(tmp, `ext-${version}`);
      fs.cpSync(path.join(ROOT, 'extension'), dir, { recursive: true });
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
      fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ ...manifest, version, update_url: updateUrl }));
      packCrx({ dir, key, out: path.join(tmp, `${version}.crx`) });
    }

    // Native messaging for this ID, from setup, in the profile Chrome reads it from.
    const fakeChrome = path.join(env.HOME, 'Library', 'Application Support', 'Google', 'Chrome');
    fs.mkdirSync(fakeChrome, { recursive: true });
    const setup = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'brisktab-setup.mjs'), 'setup', '--no-agents', '--no-wait', '--extension-id', extId], { env, encoding: 'utf8' });
    assert.equal(setup.status, 0, setup.stderr);
    fs.mkdirSync(path.join(profile, 'NativeMessagingHosts'), { recursive: true });
    fs.copyFileSync(path.join(fakeChrome, 'NativeMessagingHosts', 'com.brisktab.bridge.json'), path.join(profile, 'NativeMessagingHosts', 'com.brisktab.bridge.json'));
    // Chrome installs an extension named in this folder from its update server.
    fs.mkdirSync(path.join(profile, 'External Extensions'), { recursive: true });
    fs.writeFileSync(path.join(profile, 'External Extensions', `${extId}.json`), JSON.stringify({ external_update_url: updateUrl }));

    chrome = spawn(
      findChromium(),
      ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--use-mock-keychain', 'about:blank'],
      { stdio: 'ignore', detached: true, env: { ...env, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' } }
    );
    const portFile = path.join(profile, 'DevToolsActivePort');
    for (const t0 = Date.now(); !fs.existsSync(portFile) || fs.readFileSync(portFile, 'utf8').split('\n').length < 2; await sleep(50)) {
      if (Date.now() - t0 > 15000) throw new Error('Chromium did not start');
    }
    const [cdpPort, wsPath] = fs.readFileSync(portFile, 'utf8').trim().split('\n');
    cdp = new Cdp(`ws://127.0.0.1:${cdpPort}${wsPath}`);

    // Chrome turns off an extension installed this way until the person turns it on. Do that
    // from chrome://extensions, which is also where the installed version is read: attaching
    // DevTools to the extension itself would keep it running, and so hold the update back too.
    const { targetId } = await cdp.send('Target.createTarget', { url: 'chrome://extensions/', background: true });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const inPage = async (expression) => (await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId)).result.value;
    const installed = () => inPage(`new Promise((r) => chrome.management.get('${extId}', (e) => r(chrome.runtime.lastError ? null : { version: e.version, enabled: e.enabled })))`).catch(() => null);
    let info;
    for (const t0 = Date.now(); !(info = await installed()) && Date.now() - t0 < 30000; ) await sleep(250);
    assert.equal(info?.version, '9.0.0', 'Chrome installed the extension from the update server');
    assert.equal(await inPage(`new Promise((r) => chrome.management.setEnabled('${extId}', true, () => r(chrome.runtime.lastError?.message || 'ok')))`), 'ok');

    let status;
    for (const t0 = Date.now(); !(status = await health(port))?.extensions?.some((e) => e.meta?.version === '9.0.0') && Date.now() - t0 < 30000; ) await sleep(250);
    assert.ok(status?.extensions?.some((e) => e.meta?.version === '9.0.0'), 'the extension connected to its bridge');
    daemonPid = status.pid;

    // An agent is in the middle of a call, on a page, when the update arrives.
    await cdp.send('Target.createTarget', { url: `http://127.0.0.1:${server.address().port}/page` });
    client = new BridgeIpcClient({ ipcPath: status.ipcPath, autoStartDaemon: false });
    await client.ensureConnected();
    const callStarted = Date.now();
    const call = client.callTool('wait_for', { ms: 4000 }).then(
      () => ({ ok: true, at: Date.now() }),
      (err) => ({ ok: false, error: err.message })
    );
    await sleep(300);
    offered = '9.0.1';
    // Chrome checks for updates every few hours: have it check now, the way it does on its own.
    // (Not with the Update button on chrome://extensions, which installs at once, mid-call or not.)
    const { targetInfos } = await cdp.send('Target.getTargets');
    const worker = targetInfos.find((t) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${extId}/`));
    const { sessionId: workerSession } = await cdp.send('Target.attachToTarget', { targetId: worker.targetId, flatten: true });
    const check = await cdp.send(
      'Runtime.evaluate',
      { expression: 'new Promise((r) => chrome.runtime.requestUpdateCheck((status) => r(status)))', awaitPromise: true, returnByValue: true },
      workerSession
    );
    await cdp.send('Target.detachFromTarget', { sessionId: workerSession }).catch(() => {});
    assert.equal(check.result.value, 'update_available');

    let runningBeforeTheCallEnded = null;
    let updatedAt = 0;
    for (const t0 = Date.now(); Date.now() - t0 < 30000 && !updatedAt; await sleep(200)) {
      const v = (await installed())?.version;
      if (v === '9.0.1') updatedAt = Date.now();
      else if (Date.now() - callStarted < 3500) runningBeforeTheCallEnded = v;
    }
    const result = await call;
    assert.ok(result.ok, `the call in progress was cut off: ${result.error}`);
    assert.equal(runningBeforeTheCallEnded, '9.0.0', 'the update waited for the call');
    assert.ok(updatedAt, 'the update installed while Brisktab was connected, without a Chrome restart');
    assert.ok(updatedAt >= result.at - 250, 'it installed only after the call finished');

    for (const t0 = Date.now(); !(status = await health(port))?.extensions?.some((e) => e.meta?.version === '9.0.1') && Date.now() - t0 < 20000; ) await sleep(250);
    assert.ok(status?.extensions?.some((e) => e.meta?.version === '9.0.1'), 'the new version reconnected to the bridge by itself');
  } finally {
    await client?.close().catch(() => {});
    cdp?.close();
    try {
      process.kill(-chrome.pid, 'SIGKILL');
    } catch {}
    server?.close();
    const pid = daemonPid ?? (await health(port))?.pid;
    if (Number.isInteger(pid)) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {}
    }
    await sleep(300);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

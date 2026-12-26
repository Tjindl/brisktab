import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { BridgeDaemon } from '../server/bridge-daemon.mjs';
import { testIpcPath } from './ipc-path.mjs';

test('BridgeDaemon survives an extension WebSocket being reset (ECONNRESET)', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-reset-'));
  const token = 'reset-token';
  const daemon = new BridgeDaemon({ ipcPath: testIpcPath(tmp, 'b.sock'), wsPort: 0, token });
  const { wsPort } = await daemon.start();
  try {
    const sock = net.createConnection(wsPort, '127.0.0.1');
    await new Promise((r) => sock.once('connect', r));
    sock.write(
      `GET /?token=${token} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
    );
    await new Promise((r) => sock.once('data', r));
    while (daemon.extensions.size === 0) await new Promise((r) => setTimeout(r, 10));

    sock.resetAndDestroy(); // sends TCP RST -> server side sees ECONNRESET
    const deadline = Date.now() + 2000;
    while (daemon.extensions.size > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    assert.equal(daemon.extensions.size, 0, 'reset connection is evicted');
  } finally {
    await daemon.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('select_browser pins a session to one browser; others keep automatic routing', async () => {
  const daemon = new BridgeDaemon({ ipcPath: '/unused', token: 't', config: {} });
  const sent = [];
  const fakeExt = (id, instanceId, lastPongAt) => {
    daemon.extensions.set(id, {
      id,
      transport: 'websocket',
      connectedAt: 1,
      lastPongAt,
      meta: { instanceId, browserName: instanceId.startsWith('brave') ? 'Brave' : 'Chrome' },
      send: (msg) => {
        sent.push({ to: id, msg });
        // echo a result back like a real extension would
        queueMicrotask(() => daemon._handleExtensionMessage(id, { type: 'tool_response', id: msg.id, ok: true, result: { via: id } }));
        return true;
      },
    });
  };
  fakeExt('ext_a', 'chrome-1', 10);
  fakeExt('ext_b', 'brave-1', 20); // most recently active -> automatic default

  const list = daemon.listBrowsers('s1');
  assert.equal(list.count, 2);
  assert.equal(list.browsers.find((b) => b.selected).browser_id, 'brave-1');

  assert.equal((await daemon.invokeExtensionTool({ sessionId: 's1', tool: 'tabs_list', args: {} })).via, 'ext_b');
  daemon.selectBrowser('s1', 'chrome-1');
  assert.equal((await daemon.invokeExtensionTool({ sessionId: 's1', tool: 'tabs_list', args: {} })).via, 'ext_a');
  assert.equal((await daemon.invokeExtensionTool({ sessionId: 's2', tool: 'tabs_list', args: {} })).via, 'ext_b');
  assert.throws(() => daemon.selectBrowser('s1', 'nope'), /No connected browser/);
  // list_browsers / select_browser are answered by the daemon, never forwarded
  const before = sent.length;
  await daemon.invokeExtensionTool({ sessionId: 's1', tool: 'list_browsers', args: {} });
  assert.equal(sent.length, before);
});

/** A WebSocket client that plays the extension: connects, then hands each tool_request to onRequest. */
async function fakeWsExtension(wsPort, token, onRequest) {
  const sock = net.createConnection(wsPort, '127.0.0.1');
  await new Promise((r) => sock.once('connect', r));
  sock.write(
    `GET /?token=${token} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
      'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
  );
  let handshake = false;
  sock.on('data', (buf) => {
    if (!handshake) {
      handshake = true;
      return;
    }
    // Server frames are unmasked; small text frames are enough here.
    for (let i = 0; i < buf.length; ) {
      let len = buf[i + 1] & 0x7f;
      let off = i + 2;
      if (len === 126) {
        len = buf.readUInt16BE(i + 2);
        off = i + 4;
      }
      const text = buf.subarray(off, off + len).toString('utf8');
      i = off + len;
      try {
        const msg = JSON.parse(text);
        if (msg.type === 'tool_request') onRequest(msg, sock);
      } catch {
        // not a JSON text frame
      }
    }
  });
  return sock;
}

test('a call in flight when Chrome disconnects fails at once with a clear reason, not a timeout', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-drop-'));
  const token = 'drop-token';
  const daemon = new BridgeDaemon({ ipcPath: testIpcPath(tmp, 'b.sock'), wsPort: 0, token, requestTimeoutMs: 20000 });
  const { wsPort } = await daemon.start();
  try {
    // The extension takes the request, then goes away without answering (Chrome quit).
    await fakeWsExtension(wsPort, token, (_msg, sock) => sock.destroy());
    while (daemon.extensions.size === 0) await new Promise((r) => setTimeout(r, 10));

    const started = Date.now();
    await assert.rejects(daemon.invokeExtensionTool({ sessionId: 's1', tool: 'click', args: {} }), (err) => {
      assert.match(err.message, /Chrome disconnected while running click/);
      assert.match(err.message, /may or may not have happened/);
      return true;
    });
    assert.ok(Date.now() - started < 2000, `failed after ${Date.now() - started} ms, not at the timeout`);
  } finally {
    await daemon.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("stopping the bridge ends Chrome's connections instead of waiting for Chrome to end them", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-stop-'));
  const token = 'stop-token';
  const ipcPath = testIpcPath(tmp, 'b.sock');
  const daemon = new BridgeDaemon({ ipcPath, wsPort: 0, token });
  const { wsPort } = await daemon.start();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let stopped, native, ws;
  try {
    // Chrome over native messaging: its host keeps this connection for as long as Chrome is open.
    native = net.createConnection(ipcPath);
    await new Promise((r) => native.once('connect', r));
    native.write(JSON.stringify({ type: 'register', role: 'native-extension', meta: {} }) + '\n');
    // Chrome over the token, busy or asleep: it doesn't answer the WebSocket close.
    ws = net.createConnection({ port: wsPort, host: '127.0.0.1', allowHalfOpen: true });
    await new Promise((r) => ws.once('connect', r));
    ws.write(
      `GET /?token=${token} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
    );
    while (daemon.extensions.size < 2) await sleep(10);
    // 'end': the bridge's side is done (the half-open peer keeps its own side, so never 'close').
    // It comes only once what the bridge sent has been read: read it, as Chrome would.
    const ended = [native, ws].map((s) => new Promise((r) => s.once('end', r).resume()));

    stopped = daemon.stop().then(() => 'stopped');
    assert.equal(await Promise.race([stopped, sleep(3000).then(() => 'still waiting')]), 'stopped', 'stop() waited on Chrome');
    // Each side sees its connection end, so Chrome's native host reconnects to the next bridge.
    assert.equal(await Promise.race([Promise.all(ended).then(() => 'ended'), sleep(2000).then(() => 'still open')]), 'ended');
  } finally {
    // If stop() is stuck, ending Chrome's side lets it finish, so the test fails instead of hanging.
    native?.destroy();
    ws?.destroy();
    await (stopped || daemon.stop());
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('with no extension connected, the error tells the agent what the user should check', async () => {
  const daemon = new BridgeDaemon({ ipcPath: '/unused', token: 't', config: {}, queueWaitMs: 50 });
  await assert.rejects(daemon.invokeExtensionTool({ sessionId: 's1', tool: 'tabs_list', args: {} }), (err) => {
    assert.match(err.message, /Brisktab extension isn't connected/);
    assert.match(err.message, /chromewebstore\.google\.com\/detail\/brisktab/);
    assert.match(err.message, /npx brisktab doctor/);
    return true;
  });

  // After an extension was connected and left, say that instead.
  daemon.extensions.set('ext_a', { id: 'ext_a', transport: 'native', meta: {}, send: () => true });
  daemon._onExtensionGone('ext_a');
  await assert.rejects(daemon.invokeExtensionTool({ sessionId: 's1', tool: 'tabs_list', args: {} }), (err) => {
    assert.match(err.message, /Chrome disconnected from Brisktab \d+ s ago/);
    // A worker Chrome stopped comes back within its 30 s alarm: retrying beats bothering the user.
    assert.match(err.message, /usually reconnects by itself within 30 s: wait a few seconds and try again/);
    return true;
  });
  daemon.extensionLostAt = Date.now() - 2 * 60000;
  await assert.rejects(daemon.invokeExtensionTool({ sessionId: 's1', tool: 'tabs_list', args: {} }), (err) => {
    assert.doesNotMatch(err.message, /wait a few seconds/, 'minutes later, Chrome is likely closed');
    assert.match(err.message, /Ask the user to open Chrome, then try again/);
    return true;
  });
});

test('requests too big for one native message go in parts; an extension that cannot join them gets a clear error', async () => {
  const daemon = new BridgeDaemon({ ipcPath: '/unused', token: 't', config: {} });
  const big = { files: [{ name: 'a.bin', base64: 'A'.repeat(3 * 1024 * 1024) }], note: 'naïve "quotes" \\ ✓' };
  const frames = [];
  daemon.extensions.set('ext_n', {
    id: 'ext_n',
    transport: 'native',
    lastPongAt: 1,
    meta: { features: ['chunks'] },
    send: (msg) => {
      frames.push(msg);
      assert.ok(Buffer.byteLength(JSON.stringify(msg)) < 1024 * 1024, 'every part fits in one native message');
      if (msg.type === 'chunk' && msg.index === msg.total - 1) {
        const whole = JSON.parse(frames.map((f) => f.data).join(''));
        queueMicrotask(() =>
          daemon._handleExtensionMessage('ext_n', { type: 'tool_response', id: whole.id, ok: true, result: { size: whole.args.files[0].base64.length, note: whole.args.note } })
        );
      }
      return true;
    },
  });
  const res = await daemon.invokeExtensionTool({ sessionId: 's', tool: 'upload_file', args: big });
  assert.equal(res.size, 3 * 1024 * 1024);
  assert.equal(res.note, big.note, 'text survives being split');
  assert.ok(frames.length > 20 && frames.every((f) => f.type === 'chunk'));

  daemon.extensions.get('ext_n').meta = { version: '1.4.0' };
  await assert.rejects(daemon.invokeExtensionTool({ sessionId: 's', tool: 'upload_file', args: big }), /too big to pass to this version of the Brisktab extension/);
});

test('bridges started at the same moment leave exactly one, and it can be reached', { skip: process.platform === 'win32', timeout: 60000 }, async () => {
  const { spawn } = await import('node:child_process');
  const script = new URL('../server/bridge-daemon.mjs', import.meta.url).pathname;
  for (let round = 0; round < 3; round++) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-race-'));
    const sock = path.join(home, 'bridge.sock');
    // A socket file left by a bridge that crashed: every starter sees it as stale.
    const stale = net.createServer().listen(sock);
    await new Promise((r) => stale.once('listening', r));
    stale.close();
    fs.writeFileSync(sock, ''); // keep the path present, as a crash would
    const port = 19960 + round;
    const kids = [];
    const logs = [];
    for (let i = 0; i < 6; i++) {
      const child = spawn(process.execPath, [script], { env: { ...process.env, BRISKTAB_HOME: home, BRISKTAB_PORT: String(port) } });
      let err = '';
      child.stderr.on('data', (d) => (err += d));
      child.on('exit', () => logs.push(err));
      kids.push(child);
    }
    try {
      await new Promise((r) => setTimeout(r, 2500));
      const running = kids.filter((k) => k.exitCode === null && k.signalCode === null);
      assert.equal(running.length, 1, `round ${round}: one bridge keeps running`);
      const reachable = await new Promise((resolve) => {
        const c = net.createConnection(sock);
        c.once('connect', () => (c.end(), resolve(true)));
        c.once('error', () => resolve(false));
      });
      assert.ok(reachable, `round ${round}: its socket answers`);
      assert.ok(!logs.some((l) => /failed to start/.test(l)), `round ${round}: losers exit quietly: ${logs.join('')}`);
    } finally {
      for (const k of kids) k.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 200));
      fs.rmSync(home, { recursive: true, force: true });
    }
  }
});

test('with Chrome gone for a while, a call fails after a short wait; right after start or a drop it waits for a reconnect', async () => {
  const daemon = new BridgeDaemon({ ipcPath: '/unused', token: 't', config: {}, queueWaitMs: 3000 });
  const timeCall = async () => {
    const t0 = Date.now();
    await assert.rejects(daemon.invokeExtensionTool({ sessionId: 's1', tool: 'tabs_list', args: {} }));
    return Date.now() - t0;
  };
  // Just started: Chrome's native host or the extension may still be on its way.
  assert.ok((await timeCall()) >= 2900, 'waits the full time right after the bridge starts');

  // Up for a while, and no Chrome: nothing is about to reconnect.
  daemon.startedAt = Date.now() - 60000;
  assert.ok((await timeCall()) < 1500, 'fails fast when nothing is reconnecting');

  // Chrome dropped a moment ago: its extension reconnects within its 24 s heartbeat.
  daemon.extensionLostAt = Date.now() - 20000;
  assert.ok((await timeCall()) >= 2900, 'waits for an extension that just dropped');
  daemon.extensionLostAt = Date.now() - 5 * 60000;
  assert.ok((await timeCall()) < 1500, 'fails fast when Chrome left minutes ago');
});

test("a tool the connected extension is too old for says so, with the versions and how to update", async () => {
  const daemon = new BridgeDaemon({ ipcPath: '/unused', token: 't', config: {} });
  // The store's extension lags npm while a new version is in review: it answers as 1.4.0 did.
  daemon.extensions.set('ext_old', {
    id: 'ext_old',
    transport: 'native',
    connectedAt: Date.now(),
    lastPongAt: Date.now(),
    meta: { version: '1.4.0' },
    send: (payload) => {
      setImmediate(() => daemon._handleExtensionMessage('ext_old', { type: 'tool_response', id: payload.id, ok: false, error: `Unknown tool: ${payload.tool}` }));
      return true;
    },
  });
  await assert.rejects(daemon.invokeExtensionTool({ sessionId: 's1', tool: 'handle_dialog', args: {} }), (err) => {
    assert.match(err.message, /^handle_dialog needs a newer Brisktab extension: this Chrome has 1\.4\.0, and this tool came after it\./);
    assert.match(err.message, /chrome:\/\/extensions/);
    assert.doesNotMatch(err.message, /^Unknown tool/);
    return true;
  });
});

test('the bridge starts when its path has a space, a symlink or Windows backslashes in it', { timeout: 20000 }, async () => {
  const { spawn } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  // A home folder like "C:\Users\Ana Lima" or "/Users/Ana Lima": the script's URL spells the space
  // %20, and os.tmpdir() on macOS is a symlink (/var -> /private/var), so a check comparing the
  // URL with the path it was started from never matched there, nor on Windows (D:\ vs file:///D:/).
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-main-'));
  const dir = path.join(tmp, 'Brisktab app');
  fs.cpSync(fileURLToPath(new URL('../server', import.meta.url)), path.join(dir, 'server'), { recursive: true });
  fs.copyFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), path.join(dir, 'package.json')); // its version
  const child = spawn(process.execPath, [path.join(dir, 'server', 'bridge-daemon.mjs')], {
    env: { ...process.env, BRISKTAB_HOME: path.join(tmp, 'home'), BRISKTAB_PORT: '19953', BRISKTAB_IPC: testIpcPath(tmp, 'b.sock') },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  try {
    let err = '';
    child.stderr.on('data', (d) => (err += d));
    const exited = new Promise((r) => child.once('exit', (code) => r(`exited (code ${code}) without starting`)));
    const listening = new Promise((r) => {
      const tick = setInterval(() => /daemon listening/.test(err) && (clearInterval(tick), r('listening')), 50);
      child.once('exit', () => clearInterval(tick));
    });
    const outcome = await Promise.race([listening, exited, new Promise((r) => setTimeout(() => r('nothing after 8 s'), 8000))]);
    assert.equal(outcome, 'listening', `the bridge ${outcome}; it said: ${err || '(nothing)'}`);
  } finally {
    child.kill();
    await new Promise((r) => (child.exitCode !== null || child.signalCode ? r() : child.once('exit', r)));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

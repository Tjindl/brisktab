import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { BridgeDaemon } from '../server/bridge-daemon.mjs';

test('BridgeDaemon survives an extension WebSocket being reset (ECONNRESET)', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-reset-'));
  const token = 'reset-token';
  const daemon = new BridgeDaemon({ ipcPath: path.join(tmp, 'b.sock'), wsPort: 0, token });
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

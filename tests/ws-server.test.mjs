import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { LocalWebSocketServer, WebSocketConnection } from '../server/ws-server.mjs';

function buildMaskedClientFrame(opcode, payloadBuf, fin = true) {
  const mask = crypto.randomBytes(4);
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = (fin ? 0x80 : 0x00) | opcode;
    header[1] = 0x80 | len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = (fin ? 0x80 : 0x00) | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = (fin ? 0x80 : 0x00) | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) {
    masked[i] = payloadBuf[i] ^ mask[i & 3];
  }
  return Buffer.concat([header, mask, masked]);
}

test('WebSocketConnection decodes masked small, medium, large (>70KB), and fragmented frames', () => {
  const written = [];
  const fakeSocket = new EventEmitter();
  fakeSocket.destroyed = false;
  fakeSocket.setNoDelay = () => {};
  fakeSocket.write = (buf) => written.push(buf);
  fakeSocket.end = () => {
    fakeSocket.destroyed = true;
    fakeSocket.emit('close');
  };

  const conn = new WebSocketConnection(fakeSocket, {});
  const received = [];
  conn.on('message', (msg) => received.push(msg));

  // 1. Small masked text
  fakeSocket.emit('data', buildMaskedClientFrame(0x1, Buffer.from('hello world')));
  // 2. Medium (>126B) masked text
  const med = 'M'.repeat(1500);
  fakeSocket.emit('data', buildMaskedClientFrame(0x1, Buffer.from(med)));
  // 3. Large (>65535B) masked text (screenshot-sized!)
  const large = 'L'.repeat(72000);
  const largeFrame = buildMaskedClientFrame(0x1, Buffer.from(large));
  // Feed split across two TCP chunks
  fakeSocket.emit('data', largeFrame.subarray(0, 12345));
  fakeSocket.emit('data', largeFrame.subarray(12345));
  // 4. Fragmented 2-part message
  fakeSocket.emit('data', buildMaskedClientFrame(0x1, Buffer.from('part-1-'), false));
  fakeSocket.emit('data', buildMaskedClientFrame(0x0, Buffer.from('part-2'), true));
  // 5. Ping triggers Pong
  fakeSocket.emit('data', buildMaskedClientFrame(0x9, Buffer.from('hb')));

  assert.equal(received.length, 4);
  assert.equal(received[0], 'hello world');
  assert.equal(received[1], med);
  assert.equal(received[2], large);
  assert.equal(received[3], 'part-1-part-2');
  // Pong frame written with opcode 0xA
  assert.equal(written.length, 1);
  assert.equal(written[0][0], 0x8a);
  assert.equal(written[0].subarray(2).toString('utf8'), 'hb');
});

test('LocalWebSocketServer handles real loopback auth, small/medium/large payloads (>64KB), and echo', async () => {
  const secret = 'test-secret-token-123';
  const server = new LocalWebSocketServer({
    host: '127.0.0.1',
    port: 0,
    verifyClient: (req) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.searchParams.get('token') !== secret) {
        return { ok: false, status: 401, message: 'Unauthorized' };
      }
      return { ok: true };
    },
  });

  server.on('connection', (conn) => {
    conn.on('message', (data) => {
      conn.send(data);
    });
  });

  const { port } = await server.listen();

  try {
    // 1. Unauthorized connection must fail
    await assert.rejects(
      new Promise((resolve, reject) => {
        const bad = new WebSocket(`ws://127.0.0.1:${port}/?token=wrong`);
        bad.onopen = () => resolve('unexpected');
        bad.onerror = () => reject(new Error('rejected'));
      })
    );

    // 2. Authorized connection handles small, medium (>126B), and large (>70KB) payloads
    const ws = new WebSocket(`ws://127.0.0.1:${port}/?token=${secret}`);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error('ws open failed'));
    });

    const echo = (payload) =>
      new Promise((resolve) => {
        ws.onmessage = (ev) => resolve(ev.data);
        ws.send(payload);
      });

    const small = JSON.stringify({ hello: 'world' });
    assert.equal(await echo(small), small);

    const medium = 'M'.repeat(1200);
    assert.equal(await echo(medium), medium);

    const large = 'L'.repeat(75000);
    assert.equal(await echo(large), large);

    ws.close();
  } finally {
    await server.close();
  }
});

test('only loopback Host names are served, so a DNS-rebinding page cannot read the bridge', async () => {
  const { isLoopbackHost } = await import('../server/ws-server.mjs');
  for (const ok of ['127.0.0.1:19229', 'localhost:19229', 'LOCALHOST', '[::1]:19229', '127.0.0.1']) assert.equal(isLoopbackHost(ok), true, ok);
  for (const bad of ['evil.example:19229', '127.0.0.1.evil.example', '', undefined, 'localhost.evil.example']) assert.equal(isLoopbackHost(bad), false, String(bad));

  const { LocalWebSocketServer } = await import('../server/ws-server.mjs');
  const srv = new LocalWebSocketServer({ host: '127.0.0.1', port: 0, onHttpRequest: (_req, res) => res.end('{"ok":true}') });
  const { port } = await srv.listen();
  try {
    const http = await import('node:http');
    const get = (host) =>
      new Promise((resolve) => http.get({ host: '127.0.0.1', port, path: '/health', headers: { host } }, (res) => resolve(res.statusCode)));
    assert.equal(await get(`127.0.0.1:${port}`), 200);
    assert.equal(await get(`rebind.example:${port}`), 403);
  } finally {
    await srv.close();
  }
});

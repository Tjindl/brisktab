/**
 * Every line-based reader between the agent and Chrome gets bytes in chunks, and a chunk can end
 * inside a multibyte character. Decoding each chunk alone turns both halves into U+FFFD: non-English
 * text was silently changed in large results and arguments. Each test splits a write mid-character.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { BridgeDaemon } from '../server/bridge-daemon.mjs';
import { BridgeIpcClient } from '../server/mcp-server.mjs';
import { NativeMessageDecoder } from '../server/native-framing.mjs';
import { testIpcPath } from './ipc-path.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEXT = 'Café 中文 🙂 日本語';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Write a JSON line in two parts, split inside the first multibyte character. */
async function writeSplit(sock, obj) {
  const bytes = Buffer.from(JSON.stringify(obj) + '\n', 'utf8');
  const at = bytes.indexOf(Buffer.from('é', 'utf8')) + 1; // between é's two bytes
  sock.write(bytes.subarray(0, at));
  await sleep(30);
  sock.write(bytes.subarray(at));
}

test("the MCP server's bridge client keeps a character that arrives in two parts", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-utf8-'));
  const ipcPath = testIpcPath(tmp, 'b.sock');
  const server = net.createServer((sock) => {
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (d) => {
      buf += d;
      for (const line of buf.split('\n').slice(0, -1)) {
        const msg = JSON.parse(line);
        if (msg.type === 'tool_call') writeSplit(sock, { type: 'tool_result', id: msg.id, ok: true, result: { text: TEXT } });
      }
      buf = buf.slice(buf.lastIndexOf('\n') + 1);
    });
  });
  await new Promise((r) => server.listen(ipcPath, r));
  const client = new BridgeIpcClient({ ipcPath, autoStartDaemon: false });
  try {
    assert.equal((await client.callTool('read_page', {}, 2000)).text, TEXT);
  } finally {
    await client.close();
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('the bridge keeps a character that arrives in two parts', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-utf8-'));
  const daemon = new BridgeDaemon({ ipcPath: testIpcPath(tmp, 'b.sock'), wsPort: 0, token: 't' });
  await daemon.start();
  const sock = net.createConnection(daemon.ipcPath);
  try {
    await new Promise((r) => sock.once('connect', r));
    sock.write(JSON.stringify({ type: 'register', role: 'mcp-client', sessionId: 'utf8-session' }) + '\n');
    await writeSplit(sock, { type: 'session_info', name: TEXT });
    for (let i = 0; i < 50 && daemon.sessions.get('utf8-session')?.name !== TEXT; i++) await sleep(20);
    assert.equal(daemon.sessions.get('utf8-session')?.name, TEXT);
  } finally {
    sock.destroy();
    await daemon.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Chrome's native host keeps a character that arrives in two parts", { skip: process.platform === 'win32' }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-utf8-'));
  const ipcPath = path.join(tmp, 'b.sock');
  const server = net.createServer((sock) => {
    sock.once('data', () => writeSplit(sock, { type: 'to_extension', payload: { type: 'tool_request', id: 'r1', args: { text: TEXT } } }));
  });
  await new Promise((r) => server.listen(ipcPath, r));
  const host = spawn(process.execPath, [path.join(ROOT, 'bin', 'brisktab-native-host.mjs')], {
    env: { ...process.env, BRISKTAB_HOME: tmp, BRISKTAB_IPC: ipcPath, BRISKTAB_PORT: '19976' },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  try {
    const got = await new Promise((resolve, reject) => {
      const decoder = new NativeMessageDecoder((m) => m.type === 'tool_request' && resolve(m), reject);
      host.stdout.on('data', (d) => decoder.push(d));
      setTimeout(() => reject(new Error('no message from the host')), 5000);
    });
    assert.equal(got.args.text, TEXT);
  } finally {
    host.kill();
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

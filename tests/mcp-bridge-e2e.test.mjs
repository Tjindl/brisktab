import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { BridgeDaemon } from '../server/bridge-daemon.mjs';
import { BrisktabMcpServer, BridgeIpcClient } from '../server/mcp-server.mjs';
import { TOOL_SCHEMAS } from '../server/tool-schemas.mjs';

function createRpcClient(mcpServer, stdinStream, stdoutStream) {
  let buf = '';
  const waiters = new Map();
  let nextId = 1;

  stdoutStream.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const w = waiters.get(msg.id);
      if (w) {
        waiters.delete(msg.id);
        w(msg);
      }
    }
  });

  return (method, params = {}) => {
    const id = nextId++;
    return new Promise((resolve) => {
      waiters.set(id, resolve);
      stdinStream.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  };
}

test('End-to-End: MCP Stdio <-> BridgeDaemon IPC <-> Authenticated Extension WebSocket', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-chrome-e2e-'));
  const ipcPath = path.join(tmpDir, 'bridge.sock');
  const token = 'e2e-test-token-abcdef';

  const daemon = new BridgeDaemon({
    ipcPath,
    wsHost: '127.0.0.1',
    wsPort: 0,
    token,
    queueWaitMs: 3000,
  });

  const info = await daemon.start();
  let ws;
  let bridgeClient;

  try {
    // Spin up MCP server connected to our test daemon
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    bridgeClient = new BridgeIpcClient({ ipcPath, autoStartDaemon: false });
    const mcp = new BrisktabMcpServer({ stdin, stdout, bridgeClient });
    mcp.start();

    const rpc = createRpcClient(mcp, stdin, stdout);

    // 1. MCP initialize & tools/list
    const initRes = await rpc('initialize', { protocolVersion: '2025-03-26' });
    assert.equal(initRes.result.serverInfo.name, 'brisktab');
    assert.equal(initRes.result.serverInfo.version, JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);

    const listRes = await rpc('tools/list');
    assert.equal(listRes.result.tools.length, TOOL_SCHEMAS.length);
    assert.ok(listRes.result.tools.some((t) => t.name === 'batch_actions'));

    // 2. Test transient request queueing: issue tool call BEFORE extension connects!
    const queuedPromise = rpc('tools/call', {
      name: 'read_page',
      arguments: { mode: 'interactive', diff: true },
    });

    // Connect mock Chrome Extension 100ms later
    await new Promise((r) => setTimeout(r, 100));
    ws = new WebSocket(`ws://127.0.0.1:${info.wsPort}/?token=${token}`);
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'tool_request') {
        if (msg.tool === 'read_page') {
          ws.send(
            JSON.stringify({
              type: 'tool_response',
              id: msg.id,
              ok: true,
              result: {
                text: 'DIFF: Example\n+ [e1] button "Submit"',
                savedTokens: 900,
                savedPercent: 85,
              },
            })
          );
        } else if (msg.tool === 'screenshot') {
          ws.send(
            JSON.stringify({
              type: 'tool_response',
              id: msg.id,
              ok: true,
              result: {
                mimeType: 'image/jpeg',
                imageBase64: Buffer.from('fakejpeg').toString('base64'),
                bytes: 8,
                width: 1280,
                height: 800,
                legend: '[e1] button "Submit"',
              },
            })
          );
        }
      }
    };

    // Queued read_page must succeed once extension attaches
    const readRes = await queuedPromise;
    assert.equal(readRes.result.isError, false);
    assert.match(readRes.result.content[0].text, /\+ \[e1\] button "Submit"/);
    assert.match(readRes.result.content[0].text, /85%/);

    // 3. Screenshot returns MCP image block + Set-of-Marks legend text block
    const shotRes = await rpc('tools/call', {
      name: 'screenshot',
      arguments: { annotate: true },
    });
    assert.equal(shotRes.result.isError, false);
    assert.equal(shotRes.result.content[0].type, 'image');
    assert.equal(shotRes.result.content[0].mimeType, 'image/jpeg');
    assert.match(shotRes.result.content[1].text, /Set-of-Marks Legend/);

    // 4. Verify daemon health stats
    const status = daemon.getStatus();
    assert.equal(status.connectedExtensionCount, 1);
    assert.equal(status.activeSessions, 1);
    assert.equal(status.stats.totalCalls, 2);
  } finally {
    ws?.close();
    await bridgeClient?.close();
    await daemon.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('the app name from initialize reaches Chrome, and bad arguments never leave the MCP server', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-appname-'));
  const ipcPath = path.join(tmpDir, 'bridge.sock');
  const token = 'appname-token';
  const daemon = new BridgeDaemon({ ipcPath, wsHost: '127.0.0.1', wsPort: 0, token, queueWaitMs: 3000 });
  const info = await daemon.start();
  let ws;
  let bridgeClient;
  try {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    bridgeClient = new BridgeIpcClient({ ipcPath, autoStartDaemon: false });
    const mcp = new BrisktabMcpServer({ stdin, stdout, bridgeClient });
    mcp.start();
    const rpc = createRpcClient(mcp, stdin, stdout);

    const requests = [];
    const updates = [];
    ws = new WebSocket(`ws://127.0.0.1:${info.wsPort}/?token=${token}`);
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'sessions_update') updates.push(msg);
      if (msg.type === 'tool_request') {
        requests.push(msg);
        ws.send(JSON.stringify({ type: 'tool_response', id: msg.id, ok: true, result: { tabs: [] } }));
      }
    };
    await new Promise((r) => (ws.onopen = r));

    await rpc('initialize', { protocolVersion: '2025-03-26', clientInfo: { name: 'claude-code', version: '2.1.0' } });
    const ok = await rpc('tools/call', { name: 'tabs_list', arguments: {} });
    assert.equal(ok.result.isError, false);
    assert.equal(requests.at(-1).sessionName, 'Claude Code');
    assert.ok(updates.some((u) => u.sessions?.some((s) => s.name === 'Claude Code')), 'the extension learns which app is connected');

    const bad = await rpc('tools/call', { name: 'navigate', arguments: { link: 'https://example.com' } });
    assert.equal(bad.result.isError, true);
    assert.match(bad.result.content[0].text, /navigate wasn't run: link isn't an argument here .*; url is required/);
    assert.equal(requests.length, 1, 'the bad call never reached Chrome');
  } finally {
    ws?.close();
    await bridgeClient?.close();
    await daemon.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('a bridge that cannot start says why instead of a socket error', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-nostart-'));
  const prevHome = process.env.BRISKTAB_HOME;
  process.env.BRISKTAB_HOME = tmpDir;
  try {
    const client = new BridgeIpcClient({ ipcPath: path.join(tmpDir, 'none.sock') });
    // Stand-in for the real start: the bridge fails and logs why, as bridge-daemon.mjs does.
    client._spawnDaemon = () =>
      fs.appendFileSync(path.join(tmpDir, 'bridge.log'), '[brisktab-bridge] failed to start: port 19229 is already in use by another program\n');
    const started = Date.now();
    await assert.rejects(client.callTool('tabs_list'), /Brisktab's bridge won't start: port 19229 is already in use/);
    assert.ok(Date.now() - started < 2000, 'stops waiting once the reason is known');
  } finally {
    if (prevHome === undefined) delete process.env.BRISKTAB_HOME;
    else process.env.BRISKTAB_HOME = prevHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

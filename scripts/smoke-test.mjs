#!/usr/bin/env node
/**
 * Runs what a user runs, on whichever Node runs this script (CI checks every Node version
 * package.json allows): setup and doctor in a throwaway home, then an MCP session with the
 * installed server. The test suites themselves need a newer Node (they use its WebSocket).
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getIpcPath } from '../server/protocol.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-smoke-'));
const port = process.env.BRISKTAB_PORT || '19971';
const env = { ...process.env, HOME: home, USERPROFILE: home, BRISKTAB_PORT: port, NO_COLOR: '1' };
delete env.BRISKTAB_HOME;
const fail = async (what, detail = '') => {
  console.error(`smoke test failed: ${what}\n${detail}`);
  // On a CI machine this is all there is to go on: what the bridge said, and what doctor sees.
  const log = path.join(home, '.brisktab', 'bridge.log');
  console.error(`--- ${log}:\n${fs.existsSync(log) ? fs.readFileSync(log, 'utf8').slice(-4000) : '(none)'}`);
  const doctor = spawnSync(process.execPath, [path.join(root, 'bin', 'brisktab-setup.mjs'), 'doctor'], { env, encoding: 'utf8', timeout: 20000 });
  console.error(`--- doctor:\n${doctor.stdout}${doctor.stderr}`);
  await stopBridge();
  cleanup();
  process.exit(1);
};

/** Stop the bridge the MCP server started for this home (node:http: older Node has no fetch). */
async function stopBridge() {
  const http = await import('node:http');
  const st = await new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout: 1000 }, (res) => {
      let body = '';
      res.on('data', (d) => (body += d));
      res.on('end', () => resolve(body));
    });
    req.on('error', () => resolve('{}'));
    req.on('timeout', () => req.destroy());
  });
  let s = {};
  try {
    s = JSON.parse(st);
  } catch {}
  // Only this test's bridge. On Windows it listens on a named pipe whose name doesn't show the
  // folder, so compare with the address the bridge works out for this home.
  if (!s.pid || s.ipcPath !== getIpcPath(path.join(home, '.brisktab'))) return;
  try {
    process.kill(s.pid);
  } catch {
    return;
  }
  // Windows can't delete a folder while the bridge still has its log open: wait for it to exit.
  for (let i = 0; i < 50; i++) {
    try {
      process.kill(s.pid, 0);
    } catch {
      return;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

function cleanup() {
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

console.log(`Node ${process.version} on ${process.platform}`);
const setup = spawnSync(process.execPath, [path.join(root, 'bin', 'brisktab-setup.mjs'), 'setup', '--no-agents', '--no-wait'], { env, encoding: 'utf8' });
if (setup.status !== 0) await fail('setup exited ' + setup.status, setup.stdout + setup.stderr);
console.log('setup: ok');
const doctor = spawnSync(process.execPath, [path.join(root, 'bin', 'brisktab-setup.mjs'), 'doctor'], { env, encoding: 'utf8' });
if (!/Bridge/.test(doctor.stdout)) await fail('doctor printed nothing useful', doctor.stdout + doctor.stderr);
console.log('doctor: ok');

const mcp = spawn(process.execPath, [path.join(root, 'bin', 'brisktab-mcp.mjs')], { env, stdio: ['pipe', 'pipe', 'pipe'] });
let out = '';
let err = '';
mcp.stdout.on('data', (d) => (out += d));
mcp.stderr.on('data', (d) => (err += d));
const send = (m) => mcp.stdin.write(JSON.stringify(m) + '\n');
send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'smoke' } } });
send({ jsonrpc: '2.0', method: 'notifications/initialized' });
send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'tabs_list', arguments: {} } });

const deadline = Date.now() + 15000;
const replies = () => out.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
while (replies().length < 3 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
const byId = Object.fromEntries(replies().map((m) => [m.id, m]));
if (byId[1]?.result?.protocolVersion !== '2025-06-18') await fail('initialize', out + err);
if (!(byId[2]?.result?.tools?.length > 20)) await fail('tools/list', out + err);
// No Chrome here: the call must fail with a message for the agent, not hang or crash.
const text = byId[3]?.result?.content?.[0]?.text || '';
if (!byId[3]?.result?.isError || !/Chrome|extension/.test(text)) await fail('tools/call without Chrome', out + err);
console.log(`mcp: ok (${byId[2].result.tools.length} tools; without Chrome: "${text.slice(0, 70)}…")`);

mcp.stdin.end();
const code = await Promise.race([new Promise((r) => mcp.on('exit', r)), new Promise((r) => setTimeout(() => r('still running'), 5000))]);
if (code !== 0) {
  mcp.kill();
  await fail('the MCP server did not exit when its stdin closed: ' + code);
}
console.log('exit on stdin close: ok');
await stopBridge();
cleanup();

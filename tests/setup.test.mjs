import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STORE_ID = 'pjcegiponnjfmkbfiapcjhjahecbpdpm';

/**
 * A fake home with a Chrome profile and some agents, and a PATH holding only `node` and a
 * fake `claude` that logs its arguments. Setup must never touch the real home or the real
 * bridge, so HOME and the port are overridden and BRISKTAB_HOME is unset.
 */
function fakeMachine() {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bt-setup-')));
  const home = path.join(tmp, 'home');
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  const claudeLog = path.join(tmp, 'claude.log');
  // Like the real CLI: `mcp get` exits 1 unless the server was added.
  const added = path.join(tmp, 'claude.added');
  fs.writeFileSync(
    path.join(bin, 'claude'),
    `#!/bin/sh\necho "$@" >> '${claudeLog}'\ncase "$2" in\n  add) touch '${added}' ;;\n  remove) rm -f '${added}' ;;\n  get) [ -f '${added}' ] || exit 1 ;;\nesac\n`,
    { mode: 0o755 }
  );

  const chromeProfile =
    process.platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support', 'Google', 'Chrome')
      : path.join(home, '.config', 'google-chrome');
  fs.mkdirSync(chromeProfile, { recursive: true });
  fs.mkdirSync(path.join(home, '.gemini', 'antigravity'), { recursive: true });
  fs.mkdirSync(path.join(home, '.cursor'), { recursive: true });
  fs.writeFileSync(path.join(home, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { other: { command: 'x' } } }));

  const env = { ...process.env, HOME: home, PATH: `${bin}:/usr/bin:/bin`, BRISKTAB_PORT: '19977' };
  delete env.BRISKTAB_HOME;
  delete env.BRISKTAB_TOKEN;
  delete env.BRISKTAB_IPC;
  const run = (script, ...args) => spawnSync(process.execPath, [script, ...args], { env, encoding: 'utf8' });
  return { tmp, home, bin, claudeLog, chromeProfile, run };
}

/** What npx does: unpack the package into a cache folder and run it from there. */
function npxCopy(tmp) {
  const pkg = path.join(tmp, '_npx', 'abc123', 'node_modules', 'brisktab');
  for (const name of ['bin', 'server', 'antigravity-plugin', 'package.json', 'NOTICE']) {
    fs.cpSync(path.join(ROOT, name), path.join(pkg, name), { recursive: true });
  }
  return path.join(pkg, 'bin', 'brisktab-setup.mjs');
}

test('npx setup installs the bridge, registers native messaging and adds Brisktab to agents', { skip: process.platform === 'win32' }, () => {
  const m = fakeMachine();
  try {
    const r = m.run(npxCopy(m.tmp), 'setup', '--yes');
    assert.equal(r.status, 0, r.stderr);

    // Installed out of the npx cache, which npm may clear.
    const app = path.join(m.home, '.brisktab', 'app');
    assert.ok(fs.existsSync(path.join(app, 'bin', 'brisktab-mcp.mjs')));
    assert.ok(fs.existsSync(path.join(app, 'server', 'bridge-daemon.mjs')));

    // Native messaging points at a wrapper that names Node by absolute path.
    const manifest = JSON.parse(fs.readFileSync(path.join(m.chromeProfile, 'NativeMessagingHosts', 'com.brisktab.bridge.json'), 'utf8'));
    const wrapper = path.join(m.home, '.brisktab', 'native-host');
    assert.equal(manifest.path, wrapper);
    assert.deepEqual(manifest.allowed_origins, [`chrome-extension://${STORE_ID}/`]);
    const script = fs.readFileSync(wrapper, 'utf8');
    assert.ok(script.includes(`'${path.join(m.bin, 'node')}'`), script);
    assert.ok(script.includes(`'${path.join(app, 'bin', 'brisktab-native-host.mjs')}'`), script);
    assert.ok(fs.statSync(wrapper).mode & 0o100, 'wrapper is executable');

    const entry = { command: path.join(m.bin, 'node'), args: [path.join(app, 'bin', 'brisktab-mcp.mjs')] };
    const cursor = JSON.parse(fs.readFileSync(path.join(m.home, '.cursor', 'mcp.json'), 'utf8'));
    assert.deepEqual(cursor.mcpServers.brisktab, entry);
    assert.deepEqual(cursor.mcpServers.other, { command: 'x' }, 'other servers are kept');

    const plugin = path.join(m.home, '.gemini', 'config', 'plugins', 'brisktab');
    assert.ok(fs.existsSync(path.join(plugin, 'plugin.json')));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(plugin, 'mcp_config.json'), 'utf8')).mcpServers.brisktab, entry);

    const claude = fs.readFileSync(m.claudeLog, 'utf8');
    assert.ok(claude.includes(`mcp add --scope user brisktab -- ${entry.command} ${entry.args[0]}`), claude);

    // Agents that weren't found are left alone.
    assert.ok(!fs.existsSync(path.join(m.home, '.codeium')));
    assert.ok(!r.stdout.includes('paste this token'), 'no token needed when native messaging is registered');
  } finally {
    fs.rmSync(m.tmp, { recursive: true, force: true });
  }
});

test('setup leaves a settings file it cannot parse alone', { skip: process.platform !== 'darwin' }, () => {
  const m = fakeMachine();
  try {
    const desktop = path.join(m.home, 'Library', 'Application Support', 'Claude');
    fs.mkdirSync(desktop, { recursive: true });
    const file = path.join(desktop, 'claude_desktop_config.json');
    fs.writeFileSync(file, '{ // a comment\n}');
    const r = m.run(npxCopy(m.tmp), 'setup', '--yes');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.readFileSync(file, 'utf8'), '{ // a comment\n}');
    assert.match(r.stdout, /isn't plain JSON/);
    assert.match(r.stdout, /Claude Desktop: .*Add it by hand: npx brisktab config/);
  } finally {
    fs.rmSync(m.tmp, { recursive: true, force: true });
  }
});

test('setup from a clone runs in place and allows an unpacked extension ID', { skip: process.platform === 'win32' }, () => {
  const m = fakeMachine();
  try {
    const devId = 'a'.repeat(32);
    const r = m.run(path.join(ROOT, 'bin', 'brisktab-setup.mjs'), 'setup', '--no-agents', '--extension-id', devId);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!fs.existsSync(path.join(m.home, '.brisktab', 'app')), 'a clone is not copied');
    const script = fs.readFileSync(path.join(m.home, '.brisktab', 'native-host'), 'utf8');
    assert.ok(script.includes(path.join(ROOT, 'bin', 'brisktab-native-host.mjs')));
    const manifest = JSON.parse(fs.readFileSync(path.join(m.chromeProfile, 'NativeMessagingHosts', 'com.brisktab.bridge.json'), 'utf8'));
    assert.deepEqual(manifest.allowed_origins, [`chrome-extension://${STORE_ID}/`, `chrome-extension://${devId}/`]);
    assert.ok(!(fs.existsSync(m.claudeLog) && /mcp add/.test(fs.readFileSync(m.claudeLog, 'utf8'))), '--no-agents changes no agent');
    assert.ok(!fs.existsSync(path.join(m.home, '.gemini', 'config', 'plugins')));
  } finally {
    fs.rmSync(m.tmp, { recursive: true, force: true });
  }
});

test('uninstall removes what setup added and nothing else', { skip: process.platform === 'win32' }, () => {
  const m = fakeMachine();
  try {
    const setupScript = npxCopy(m.tmp);
    assert.equal(m.run(setupScript, 'setup', '--yes').status, 0);
    const r = m.run(setupScript, 'uninstall');
    assert.equal(r.status, 0, r.stderr);

    assert.ok(!fs.existsSync(path.join(m.chromeProfile, 'NativeMessagingHosts', 'com.brisktab.bridge.json')));
    assert.ok(!fs.existsSync(path.join(m.home, '.brisktab')));
    assert.ok(!fs.existsSync(path.join(m.home, '.gemini', 'config', 'plugins', 'brisktab')));
    const cursor = JSON.parse(fs.readFileSync(path.join(m.home, '.cursor', 'mcp.json'), 'utf8'));
    assert.deepEqual(cursor.mcpServers, { other: { command: 'x' } });
    assert.match(fs.readFileSync(m.claudeLog, 'utf8'), /mcp remove --scope user brisktab/);
  } finally {
    fs.rmSync(m.tmp, { recursive: true, force: true });
  }
});

test('unknown options are rejected instead of ignored', () => {
  const m = fakeMachine();
  try {
    const r = m.run(path.join(ROOT, 'bin', 'brisktab-setup.mjs'), '--frobnicate');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Unknown option "--frobnicate"/);
  } finally {
    fs.rmSync(m.tmp, { recursive: true, force: true });
  }
});

test('--agents gives exactly the named apps access', { skip: process.platform === 'win32' }, () => {
  const m = fakeMachine();
  try {
    const setupScript = npxCopy(m.tmp);
    const r = m.run(setupScript, 'setup', '--agents', 'cursor');
    assert.equal(r.status, 0, r.stderr);
    assert.ok(JSON.parse(fs.readFileSync(path.join(m.home, '.cursor', 'mcp.json'), 'utf8')).mcpServers.brisktab);
    assert.ok(!fs.existsSync(path.join(m.home, '.gemini', 'config', 'plugins', 'brisktab')), 'Antigravity not chosen');
    assert.doesNotMatch(fs.existsSync(m.claudeLog) ? fs.readFileSync(m.claudeLog, 'utf8') : '', /mcp add/);
    assert.match(r.stdout, /Cursor can now use Chrome/);
    assert.match(r.stdout, /Once the extension is added, restart Cursor, then ask/);
    assert.doesNotMatch(r.stdout, /\x1b\[/, 'no colour codes when not writing to a terminal');

    // Later: swap Cursor for Antigravity.
    const a = m.run(setupScript, 'agents', '--agents', 'antigravity');
    assert.equal(a.status, 0, a.stderr);
    assert.ok(fs.existsSync(path.join(m.home, '.gemini', 'config', 'plugins', 'brisktab', 'plugin.json')));
    assert.equal(JSON.parse(fs.readFileSync(path.join(m.home, '.cursor', 'mcp.json'), 'utf8')).mcpServers.brisktab, undefined);
    assert.match(a.stdout, /Antigravity can now use Chrome/);
    assert.match(a.stdout, /Cursor no longer has access/);
    assert.match(a.stdout, /Restart Antigravity and Cursor/);
  } finally {
    fs.rmSync(m.tmp, { recursive: true, force: true });
  }
});

test('without a terminal and without --agents, setup leaves apps alone and agents lists them', { skip: process.platform === 'win32' }, () => {
  const m = fakeMachine();
  try {
    const setupScript = npxCopy(m.tmp);
    const r = m.run(setupScript, 'setup');
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!fs.existsSync(path.join(m.home, '.gemini', 'config', 'plugins', 'brisktab')));
    assert.match(r.stdout, /Choose which can use Chrome: npx brisktab agents/);

    const a = m.run(setupScript, 'agents');
    assert.equal(a.status, 0, a.stderr);
    assert.match(a.stdout, /Antigravity\s+no access/);
    assert.match(a.stdout, /npx brisktab agents --agents antigravity,claude-code,cursor/);
  } finally {
    fs.rmSync(m.tmp, { recursive: true, force: true });
  }
});

test('--agents rejects apps it does not know or cannot find', { skip: process.platform === 'win32' }, () => {
  const m = fakeMachine();
  try {
    const setupScript = npxCopy(m.tmp);
    const bogus = m.run(setupScript, 'agents', '--agents', 'notepad');
    assert.equal(bogus.status, 1);
    assert.match(bogus.stderr, /Unknown app "notepad"/);
    const missing = m.run(setupScript, 'agents', '--agents', 'windsurf');
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /windsurf isn't installed on this computer/);
  } finally {
    fs.rmSync(m.tmp, { recursive: true, force: true });
  }
});

test('config prints an MCP entry pointing at the installed bridge', { skip: process.platform === 'win32' }, () => {
  const m = fakeMachine();
  try {
    const setupScript = npxCopy(m.tmp);
    assert.equal(m.run(setupScript, 'setup', '--no-agents').status, 0);
    const r = m.run(setupScript, 'config');
    assert.equal(r.status, 0, r.stderr);
    const json = JSON.parse(r.stdout.slice(r.stdout.indexOf('{'), r.stdout.lastIndexOf('}') + 1));
    assert.deepEqual(json.mcpServers.brisktab.args, [path.join(m.home, '.brisktab', 'app', 'bin', 'brisktab-mcp.mjs')]);
  } finally {
    fs.rmSync(m.tmp, { recursive: true, force: true });
  }
});

test('doctor ends with each problem and its fix, including why the bridge last failed to start', { skip: process.platform === 'win32' }, () => {
  const m = fakeMachine();
  try {
    const setupScript = npxCopy(m.tmp);
    assert.equal(m.run(setupScript, 'setup', '--agents', 'cursor', '--no-wait').status, 0);
    fs.appendFileSync(path.join(m.home, '.brisktab', 'bridge.log'), '[brisktab-bridge] failed to start: port 1 is already in use by another program\n');
    const r = m.run(setupScript, 'doctor');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Cursor\s+has access/);
    assert.match(r.stdout, /! The bridge won't start: port 1 is already in use by another program/);
    assert.doesNotMatch(r.stdout, /Everything is in place/);
  } finally {
    fs.rmSync(m.tmp, { recursive: true, force: true });
  }
});

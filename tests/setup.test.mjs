import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { NativeMessageDecoder, encodeNativeMessage } from '../server/native-framing.mjs';
import { BridgeIpcClient } from '../server/mcp-server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STORE_ID = 'pjcegiponnjfmkbfiapcjhjahecbpdpm';

/**
 * A fake home with a Chrome profile and some agents, and a PATH holding only `node` and a
 * fake `claude` that logs its arguments. Setup must never touch the real home or the real
 * bridge, so HOME and the port are overridden and BRISKTAB_HOME is unset.
 */
function fakeMachine({ homeName = 'home' } = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bt-setup-')));
  const home = path.join(tmp, homeName);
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
  return { tmp, home, bin, claudeLog, chromeProfile, env, run };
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

    // Apps run a launcher that names Node and the server, and finds Node again if it moves.
    const entry = { command: path.join(m.home, '.brisktab', 'mcp'), args: [] };
    const launcher = fs.readFileSync(entry.command, 'utf8');
    assert.ok(launcher.includes(`NODE='${path.join(m.bin, 'node')}'`), launcher);
    assert.ok(launcher.includes(`'${path.join(app, 'bin', 'brisktab-mcp.mjs')}'`), launcher);
    const cursor = JSON.parse(fs.readFileSync(path.join(m.home, '.cursor', 'mcp.json'), 'utf8'));
    assert.deepEqual(cursor.mcpServers.brisktab, entry);
    assert.deepEqual(cursor.mcpServers.other, { command: 'x' }, 'other servers are kept');

    const plugin = path.join(m.home, '.gemini', 'config', 'plugins', 'brisktab');
    assert.ok(fs.existsSync(path.join(plugin, 'plugin.json')));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(plugin, 'mcp_config.json'), 'utf8')).mcpServers.brisktab, entry);

    const claude = fs.readFileSync(m.claudeLog, 'utf8');
    assert.ok(claude.includes(`mcp add --scope user brisktab -- ${entry.command}`), claude);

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

test("setup leaves a read-only settings file, or one whose mcpServers isn't a set of servers, alone and says why", { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  const m = fakeMachine();
  const file = path.join(m.home, '.cursor', 'mcp.json');
  try {
    const setupScript = npxCopy(m.tmp);
    fs.writeFileSync(file, '{"mcpServers":["mine"]}');
    const odd = m.run(setupScript, 'setup', '--agents', 'cursor');
    assert.equal(fs.readFileSync(file, 'utf8'), '{"mcpServers":["mine"]}');
    assert.match(odd.stdout, /Cursor: ~\/\.cursor\/mcp\.json has an "mcpServers" that isn't a set of named servers, so it was left alone/);

    fs.writeFileSync(file, '{"mcpServers":{}}');
    fs.chmodSync(file, 0o444);
    const ro = m.run(setupScript, 'setup', '--agents', 'cursor');
    assert.equal(fs.readFileSync(file, 'utf8'), '{"mcpServers":{}}');
    assert.match(ro.stdout, /Cursor: ~\/\.cursor\/mcp\.json can't be changed \(no permission to write it\), so it was left alone/);
    assert.doesNotMatch(ro.stdout, /EACCES/);

    // Taking access away hits the same wall: said plainly too.
    fs.chmodSync(file, 0o644);
    assert.equal(m.run(setupScript, 'setup', '--agents', 'cursor').status, 0);
    fs.chmodSync(file, 0o444);
    const off = m.run(setupScript, 'agents', '--agents', 'antigravity');
    assert.match(off.stdout + off.stderr, /Cursor: ~\/\.cursor\/mcp\.json can't be changed \(no permission to write it\)/);
    assert.doesNotMatch(off.stdout + off.stderr, /EACCES/);
  } finally {
    fs.chmodSync(file, 0o644);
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

test('--help lists the commands and --version prints the version, without setting anything up', () => {
  const m = fakeMachine();
  try {
    for (const flag of ['--help', '-h', 'help']) {
      const r = m.run(path.join(ROOT, 'bin', 'brisktab-setup.mjs'), flag);
      assert.equal(r.status, 0, flag);
      for (const cmd of ['setup', 'agents', 'config', 'doctor', 'uninstall']) assert.match(r.stdout, new RegExp(`npx brisktab ${cmd}\\b`), `${flag} lists ${cmd}`);
      assert.match(r.stdout, /--agents/);
    }
    const v = m.run(path.join(ROOT, 'bin', 'brisktab-setup.mjs'), '--version');
    assert.equal(v.stdout.trim(), JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version);
    assert.ok(!fs.existsSync(path.join(m.home, '.brisktab')), 'nothing was set up');
    assert.match(m.run(path.join(ROOT, 'bin', 'brisktab-setup.mjs'), '--nope').stderr, /npx brisktab --help/);
  } finally {
    fs.rmSync(m.tmp, { recursive: true, force: true });
  }
});

test('on a Node.js older than 18, setup stops and says which version it needs, and doctor says it too', () => {
  const m = fakeMachine();
  try {
    // Run the real script, with Node reporting itself as 16 (CI has no Node 16 to run it with).
    const as16 = (cmd) =>
      spawnSync(
        process.execPath,
        ['--input-type=module', '-e', `Object.defineProperty(process.versions, 'node', { value: '16.20.2' }); process.argv = [process.argv[0], 'x', '${cmd}']; await import(${JSON.stringify(pathToFileURL(npxCopy(m.tmp)).href)});`],
        { env: { ...process.env, HOME: m.home, PATH: `${m.bin}:/usr/bin:/bin`, BRISKTAB_PORT: '19977' }, encoding: 'utf8' }
      );
    const r = as16('setup');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Brisktab needs Node\.js 18 or newer, and this is 16\.20\.2/);
    assert.match(r.stderr, /nodejs\.org/);
    assert.ok(!fs.existsSync(path.join(m.home, '.brisktab', 'mcp')), 'no launcher that would refuse this Node');
    assert.match(as16('doctor').stdout, /Node\.js 16\.20\.2 is too old: Brisktab needs 18 or newer/);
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
    // An open Cursor loads a newly added server by itself (checked with Cursor 2.6), so: no restart.
    assert.match(r.stdout, /Once the extension is added, ask Cursor: "List my open Chrome tabs\."/);
    assert.doesNotMatch(r.stdout, /restart/i);
    assert.doesNotMatch(r.stdout, /\x1b\[/, 'no colour codes when not writing to a terminal');

    // Later: swap Cursor for Antigravity.
    const a = m.run(setupScript, 'agents', '--agents', 'antigravity');
    assert.equal(a.status, 0, a.stderr);
    assert.ok(fs.existsSync(path.join(m.home, '.gemini', 'config', 'plugins', 'brisktab', 'plugin.json')));
    assert.equal(JSON.parse(fs.readFileSync(path.join(m.home, '.cursor', 'mcp.json'), 'utf8')).mcpServers.brisktab, undefined);
    assert.match(a.stdout, /Antigravity can now use Chrome/);
    assert.match(a.stdout, /Cursor no longer has access/);
    // Antigravity only loads it on start (checked with 2.42); Cursor drops it by itself.
    assert.match(a.stdout, /Restart Antigravity if it's open, so the change takes effect\./);
    assert.doesNotMatch(a.stdout, /Restart[^\n]*Cursor/);

    // Setup names the restart the same way.
    m.run(setupScript, 'agents', '--agents', 'none');
    const s = m.run(setupScript, 'setup', '--agents', 'antigravity,cursor');
    assert.match(s.stdout, /restart Antigravity if it's open, then ask: "List my open Chrome tabs\."/);
  } finally {
    fs.rmSync(m.tmp, { recursive: true, force: true });
  }
});

test("an update refreshes the apps that have access, and doctor flags an entry whose Node is gone", { skip: process.platform === 'win32' }, () => {
  const m = fakeMachine();
  const file = path.join(m.home, '.cursor', 'mcp.json');
  try {
    const setupScript = npxCopy(m.tmp);
    // How 1.6.0 left it: a fixed Node path, here one that an nvm update removed.
    const old = { command: path.join(m.tmp, 'nvm', 'v20.1.0', 'bin', 'node'), args: [path.join(m.home, '.brisktab', 'app', 'bin', 'brisktab-mcp.mjs')] };
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { other: { command: 'x' }, brisktab: old } }));
    const before = m.run(setupScript, 'doctor');
    assert.match(before.stdout, /Cursor\s+has access, but can't start Brisktab/);
    assert.match(before.stdout, new RegExp(`Cursor starts Brisktab with ${old.command.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}, which is gone`));
    assert.match(before.stdout, /Fix:\S* npx brisktab setup/);

    // Updating without a terminal (an agent running it) keeps who has access, with current entries.
    const r = m.run(setupScript, 'setup');
    assert.equal(r.status, 0, r.stderr);
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(cfg.mcpServers.brisktab, { command: path.join(m.home, '.brisktab', 'mcp'), args: [] });
    assert.deepEqual(cfg.mcpServers.other, { command: 'x' });
    assert.ok(!fs.existsSync(path.join(m.home, '.gemini', 'config', 'plugins', 'brisktab')), 'no app gains access');
    assert.match(r.stdout, /Cursor has access/);
    assert.doesNotMatch(m.run(setupScript, 'doctor').stdout, /can't start Brisktab/);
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
    assert.equal(json.mcpServers.brisktab.command, path.join(m.home, '.brisktab', 'mcp'));
    const launcher = fs.readFileSync(json.mcpServers.brisktab.command, 'utf8');
    assert.ok(launcher.includes(path.join(m.home, '.brisktab', 'app', 'bin', 'brisktab-mcp.mjs')), launcher);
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

test('the launchers find another Node 18+ when the one setup used is gone, and skip older ones', { skip: process.platform === 'win32' }, () => {
  const m = fakeMachine();
  try {
    assert.equal(m.run(npxCopy(m.tmp), 'setup', '--no-agents', '--no-wait').status, 0);
    // An nvm folder with a too-old Node and a usable one; then the Node setup used disappears.
    const nvm = path.join(m.home, '.nvm', 'versions', 'node');
    fs.mkdirSync(path.join(nvm, 'v16.20.2', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(nvm, 'v16.20.2', 'bin', 'node'), '#!/bin/sh\nexit 1\n', { mode: 0o755 }); // fails the version check
    fs.mkdirSync(path.join(nvm, 'v24.0.0', 'bin'), { recursive: true });
    fs.symlinkSync(process.execPath, path.join(nvm, 'v24.0.0', 'bin', 'node'));
    fs.rmSync(path.join(m.bin, 'node'));

    const doctor = m.run(npxCopy(m.tmp), 'doctor');
    assert.match(doctor.stdout, /Node\.js moved: Brisktab was set up with .*, which is gone/);

    const launcher = path.join(m.home, '.brisktab', 'mcp');
    const r = spawnSync('sh', ['-x', launcher], { input: '', encoding: 'utf8', env: { HOME: m.home, PATH: '/usr/bin:/bin' } });
    const chosen = /^\+ exec (\S+)/m.exec(r.stderr)?.[1];
    assert.ok(chosen, r.stderr);
    assert.ok(!chosen.includes('v16'), `skips the old Node: ${chosen}`);
    const major = Number(spawnSync(chosen, ['-p', 'process.versions.node.split(".")[0]'], { encoding: 'utf8' }).stdout);
    assert.ok(major >= 18, `${chosen} is Node ${major}`);
    assert.equal(r.status, 0, 'the server ran and exited when stdin closed');
  } finally {
    // The server may have started a bridge for this home (on the fake machine's port): stop it.
    for (let i = 0; i < 15; i++) {
      const st = spawnSync('curl', ['-s', '--max-time', '0.3', 'http://127.0.0.1:19977/health'], { encoding: 'utf8' }).stdout;
      const pid = /"pid":(\d+)/.exec(st)?.[1];
      if (pid && st.includes(m.home)) {
        process.kill(Number(pid), 'SIGTERM');
        break;
      }
      spawnSync('sleep', ['0.1']);
    }
    fs.rmSync(m.tmp, { recursive: true, force: true });
  }
});

test("with no usable Node, Chrome's launcher answers with a native message the extension shows", { skip: process.platform === 'win32' }, async () => {
  const { NativeMessageDecoder } = await import('../server/native-framing.mjs');
  const m = fakeMachine();
  try {
    assert.equal(m.run(npxCopy(m.tmp), 'setup', '--no-agents', '--no-wait').status, 0);
    const script = fs.readFileSync(path.join(m.home, '.brisktab', 'native-host'), 'utf8');
    const say = script.split('\n').find((l) => l.trim().startsWith("printf '\\"));
    assert.ok(say, script);
    const out = spawnSync('sh', ['-c', say]).stdout;
    const got = [];
    new NativeMessageDecoder((msg) => got.push(msg), (err) => assert.fail(err.message)).push(out);
    assert.equal(got.length, 1, 'exactly one well-formed message');
    assert.equal(got[0].type, 'host_error');
    assert.match(got[0].message, /can't find Node\.js 18 or newer .*npx brisktab setup/);
  } finally {
    fs.rmSync(m.tmp, { recursive: true, force: true });
  }
});

const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The fake machine's bridge status, or null when none answers. */
async function fakeHealth() {
  try {
    const res = await fetch('http://127.0.0.1:19977/health', { signal: AbortSignal.timeout(500) });
    return await res.json();
  } catch {
    return null;
  }
}

async function until(check, label, ms = 10000) {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) if (await check()) return;
  assert.fail(`timed out waiting for ${label}`);
}

/** Run a command of the installed package the way a terminal-less shell would, without blocking. */
function runAsync(m, script, ...args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { env: m.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

/**
 * Chrome with the extension: Chrome starts the installed native host, and the extension says
 * hello each time the host reaches a bridge.
 */
function fakeChrome(m, meta) {
  const host = spawn(process.execPath, [path.join(m.home, '.brisktab', 'app', 'bin', 'brisktab-native-host.mjs')], {
    env: m.env,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const decoder = new NativeMessageDecoder((msg) => {
    if (msg?.type === 'native_connected') host.stdin.write(encodeNativeMessage({ type: 'hello', meta }));
  });
  host.stdout.on('data', (chunk) => decoder.push(chunk));
  return host;
}

/** Stop whatever bridge the fake machine left running. */
async function stopFakeBridge(m) {
  const h = await fakeHealth();
  if (Number.isInteger(h?.pid) && String(h.ipcPath).startsWith(m.home)) process.kill(h.pid, 'SIGKILL');
}

test('an update replaces a bridge that hangs on stopping, and Chrome reconnects to the new one by itself', { skip: process.platform === 'win32', timeout: 60000 }, async () => {
  const m = fakeMachine();
  let old, chrome;
  try {
    const setupScript = npxCopy(m.tmp);
    assert.equal(m.run(setupScript, 'setup', '--agents', 'cursor', '--no-wait').status, 0);
    const { ipcPath } = JSON.parse(fs.readFileSync(path.join(m.home, '.brisktab', 'bridge.json'), 'utf8'));
    // What 1.7.1 and older do on SIGTERM: stop listening, then wait for every connection to end.
    // Chrome's never does, so the old bridge stays, holding Chrome, while agents reach the new one.
    const oldBridge = path.join(m.tmp, 'old', 'server', 'bridge-daemon.mjs');
    fs.mkdirSync(path.dirname(oldBridge), { recursive: true });
    fs.writeFileSync(
      oldBridge,
      `import net from 'node:net';
import http from 'node:http';
const conns = new Set();
const ipc = net.createServer((s) => { conns.add(s); s.on('close', () => conns.delete(s)); s.resume(); }).listen(${JSON.stringify(ipcPath)});
const web = http.createServer((q, r) => r.end(JSON.stringify({ ok: true, appVersion: '1.6.0', pid: process.pid, ipcPath: ${JSON.stringify(ipcPath)}, connectedExtensionCount: conns.size, extensions: [], activeSessions: 0 }))).listen(19977, '127.0.0.1');
process.on('SIGTERM', () => { ipc.close(); web.close(); });
`
    );
    old = spawn(process.execPath, [oldBridge], { env: m.env, stdio: 'ignore' });
    const oldGone = new Promise((r) => old.once('exit', r));
    await until(async () => (await fakeHealth())?.appVersion === '1.6.0', 'the old bridge');
    chrome = fakeChrome(m, { browserName: 'Google Chrome', version: VERSION });
    await until(async () => (await fakeHealth())?.connectedExtensionCount === 1, 'Chrome to reach the old bridge');

    const r = await runAsync(m, setupScript, 'setup', '--agents', 'cursor');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`Restarted the bridge on ${VERSION.replace(/\./g, '\\.')}`));
    assert.equal(await Promise.race([oldGone.then(() => 'gone'), sleep(500).then(() => 'still running')]), 'gone', 'the old bridge was left running');
    assert.match(r.stdout, /Extension connected/, r.stdout);
    assert.doesNotMatch(r.stdout, /Add the extension/);
    const h = await fakeHealth();
    assert.equal(h?.appVersion, VERSION);
    assert.ok(h.connectedExtensionCount >= 1, 'Chrome is connected to the new bridge');
  } finally {
    chrome?.kill();
    old?.kill('SIGKILL');
    await stopFakeBridge(m);
    fs.rmSync(m.tmp, { recursive: true, force: true });
  }
});

test('doctor says when the Chrome extension is older than Brisktab, and how to update it', { skip: process.platform === 'win32', timeout: 30000 }, async () => {
  const m = fakeMachine();
  let chrome;
  try {
    const setupScript = npxCopy(m.tmp);
    assert.equal(m.run(setupScript, 'setup', '--agents', 'cursor', '--no-wait').status, 0);
    // The native host starts the bridge, as it does when Chrome opens.
    chrome = fakeChrome(m, { browserName: 'Google Chrome', version: '1.4.0' });
    await until(async () => (await fakeHealth())?.extensions?.some((e) => e.meta?.version === '1.4.0'), 'the extension');

    const r = await runAsync(m, setupScript, 'doctor');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Google Chrome, extension 1\.4\.0/);
    assert.match(r.stdout, new RegExp(`! The Chrome extension is 1\\.4\\.0, older than Brisktab ${VERSION.replace(/\./g, '\\.')}`));
    assert.match(r.stdout, /chrome:\/\/extensions/);
    assert.doesNotMatch(r.stdout, /Everything is in place/);
  } finally {
    chrome?.kill();
    await stopFakeBridge(m);
    fs.rmSync(m.tmp, { recursive: true, force: true });
  }
});

test('a home folder with a long path still gets a bridge that Chrome and agents reach', { skip: process.platform === 'win32', timeout: 30000 }, async () => {
  // A socket's path has a size limit (104 bytes on macOS, 108 on Linux), and under a home folder
  // this deep ~/.brisktab/bridge.sock is past it: the bridge couldn't start at all.
  const m = fakeMachine({ homeName: 'a-home-folder-with-a-long-name-'.repeat(3) });
  let chrome, client, h;
  try {
    assert.ok(Buffer.byteLength(path.join(m.home, '.brisktab', 'bridge.sock')) > 108);
    assert.equal(m.run(npxCopy(m.tmp), 'setup', '--agents', 'cursor', '--no-wait').status, 0);
    chrome = fakeChrome(m, { browserName: 'Google Chrome', version: VERSION });
    await until(async () => (h = await fakeHealth())?.connectedExtensionCount > 0, 'Chrome to reach a bridge');

    // Agents find the bridge where it listens, in a folder only this user can open.
    const { ipcPath } = JSON.parse(fs.readFileSync(path.join(m.home, '.brisktab', 'bridge.json'), 'utf8'));
    assert.equal(ipcPath, h.ipcPath);
    const dir = fs.lstatSync(path.dirname(ipcPath));
    assert.ok(dir.isDirectory() && dir.uid === process.getuid() && (dir.mode & 0o777) === 0o700, 'a private folder of this user');
    client = new BridgeIpcClient({ ipcPath, autoStartDaemon: false });
    await client.ensureConnected();
  } finally {
    await client?.close().catch(() => {});
    chrome?.kill();
    if (Number.isInteger(h?.pid)) process.kill(h.pid, 'SIGKILL');
    if (h?.ipcPath) fs.rmSync(h.ipcPath, { force: true });
    fs.rmSync(m.tmp, { recursive: true, force: true });
  }
});

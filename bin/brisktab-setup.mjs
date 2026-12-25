#!/usr/bin/env node
/**
 * Brisktab setup, doctor and uninstall.
 *
 * Usage:
 *   npx brisktab setup        # install the bridge, connect Chrome, add Brisktab to your agents
 *   npx brisktab doctor       # check that everything is in place
 *   npx brisktab uninstall    # remove everything setup added
 *
 * From a clone the same commands are `npm run setup`, `npm run doctor` and
 * `node bin/brisktab-setup.mjs uninstall`; a clone runs in place instead of being copied.
 *
 * Options:
 *   --yes, -y             Add Brisktab to every agent found without asking
 *   --no-agents           Don't change any agent's settings
 *   --extension-id ID     Also allow this extension ID (an unpacked copy) to connect; repeatable
 *   --install-plugin      Install the Antigravity plugin even if Antigravity wasn't found
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import readline from 'node:readline/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ensureBridgeConfig, getBridgeConfigPath, getConfigDir, NATIVE_HOST_NAME } from '../server/protocol.mjs';

export const STORE_EXTENSION_ID = 'pjcegiponnjfmkbfiapcjhjahecbpdpm';
export const STORE_URL = `https://chromewebstore.google.com/detail/brisktab/${STORE_EXTENSION_ID}`;

const SOURCE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PKG = JSON.parse(fs.readFileSync(path.join(SOURCE_ROOT, 'package.json'), 'utf8'));
const APP_FILES = ['bin', 'server', 'antigravity-plugin', 'package.json', 'LICENSE', 'NOTICE'];
const SERVER_NAME = 'brisktab';

// npx runs packages from a cache that npm may clear at any time, and Chrome and the
// agents keep the paths setup gives them, so a cached copy is installed somewhere stable.
const RUNNING_FROM_PACKAGE_CACHE = /[\\/](node_modules|_npx)[\\/]/.test(SOURCE_ROOT);

const home = () => os.homedir();
const tilde = (p) => (p.startsWith(home() + path.sep) ? '~' + p.slice(home().length) : p);
const appDir = () => path.join(getConfigDir(), 'app');
const nativeHostWrapper = () => path.join(getConfigDir(), 'native-host');

function parseArgs(argv) {
  const args = { command: 'setup', yes: false, agents: true, extensionIds: [], forcePlugin: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === 'setup' || a === 'doctor' || a === 'uninstall') args.command = a;
    else if (a === '--doctor') args.command = 'doctor';
    else if (a === '--yes' || a === '-y') args.yes = true;
    else if (a === '--no-agents') args.agents = false;
    else if (a === '--install-plugin') args.forcePlugin = true;
    else if (a === '--extension-id' && argv[i + 1]) args.extensionIds.push(argv[++i].trim());
    else throw new Error(`Unknown option "${a}". Commands: setup, doctor, uninstall.`);
  }
  for (const id of args.extensionIds) {
    if (!/^[a-p]{32}$/.test(id)) {
      throw new Error(`Invalid Chrome extension ID "${id}". Expected 32 lowercase letters (a-p).`);
    }
  }
  return args;
}

/** Copy the bridge out of the npx cache (no-op for a clone). Returns the directory to run from. */
function installApp() {
  if (!RUNNING_FROM_PACKAGE_CACHE) return SOURCE_ROOT;
  const dest = appDir();
  const staging = `${dest}.new`;
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true });
  for (const name of APP_FILES) {
    const src = path.join(SOURCE_ROOT, name);
    if (fs.existsSync(src)) fs.cpSync(src, path.join(staging, name), { recursive: true });
  }
  // A running bridge has already loaded its code, so swapping the folder under it is safe.
  fs.rmSync(dest, { recursive: true, force: true });
  fs.renameSync(staging, dest);
  return dest;
}

/**
 * The Node binary to put in Chrome's and the agents' settings. Prefer the PATH entry that
 * resolves to the running Node (e.g. /opt/homebrew/bin/node) over process.execPath, which
 * for Homebrew is a versioned Cellar path that disappears on the next upgrade.
 */
function stableNodePath() {
  let running;
  try {
    running = fs.realpathSync(process.execPath);
  } catch {
    return process.execPath;
  }
  const name = process.platform === 'win32' ? 'node.exe' : 'node';
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      if (fs.realpathSync(candidate) === running) return candidate;
    } catch {
      // not here
    }
  }
  return process.execPath;
}

function mcpEntry(nodePath, root) {
  const entry = { command: nodePath, args: [path.join(root, 'bin', 'brisktab-mcp.mjs')] };
  if (process.env.BRISKTAB_HOME) entry.env = { BRISKTAB_HOME: getConfigDir() };
  return entry;
}

// ---------------------------------------------------------------------------
// Native messaging: lets Chrome start the bridge for the extension, with no token.

function getNativeMessagingDirs() {
  const h = home();
  if (process.platform === 'darwin') {
    const as = path.join(h, 'Library', 'Application Support');
    return [
      ['Google Chrome', path.join(as, 'Google', 'Chrome')],
      ['Chrome Canary', path.join(as, 'Google', 'Chrome Canary')],
      ['Brave', path.join(as, 'BraveSoftware', 'Brave-Browser')],
      ['Chromium', path.join(as, 'Chromium')],
      ['Arc', path.join(as, 'Arc', 'User Data')],
      ['Microsoft Edge', path.join(as, 'Microsoft Edge')],
      ['Vivaldi', path.join(as, 'Vivaldi')],
    ].map(([browser, dir]) => ({ browser, dir: path.join(dir, 'NativeMessagingHosts'), profile: dir }));
  }
  if (process.platform === 'linux') {
    const cfg = path.join(h, '.config');
    return [
      ['Google Chrome', path.join(cfg, 'google-chrome')],
      ['Chromium', path.join(cfg, 'chromium')],
      ['Brave', path.join(cfg, 'BraveSoftware', 'Brave-Browser')],
      ['Microsoft Edge', path.join(cfg, 'microsoft-edge')],
      ['Vivaldi', path.join(cfg, 'vivaldi')],
    ].map(([browser, dir]) => ({ browser, dir: path.join(dir, 'NativeMessagingHosts'), profile: dir }));
  }
  return []; // Windows registers hosts in the registry; not automated yet.
}

const shQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/** Register the host for every installed browser. Returns the browser names. */
function registerNativeMessaging(nodePath, root, extraIds) {
  const targets = getNativeMessagingDirs().filter((t) => fs.existsSync(t.profile));
  if (targets.length === 0) return [];

  // Chrome starts the host with a minimal PATH (none of Homebrew's or nvm's directories
  // when launched from the Dock), so `#!/usr/bin/env node` can't be relied on: the
  // wrapper names Node by absolute path.
  const wrapper = nativeHostWrapper();
  const lines = ['#!/bin/sh'];
  if (process.env.BRISKTAB_HOME) lines.push(`BRISKTAB_HOME=${shQuote(getConfigDir())}; export BRISKTAB_HOME`);
  lines.push(`exec ${shQuote(nodePath)} ${shQuote(path.join(root, 'bin', 'brisktab-native-host.mjs'))} "$@"`);
  fs.writeFileSync(wrapper, lines.join('\n') + '\n', { mode: 0o755 });
  fs.chmodSync(wrapper, 0o755);

  const ids = [STORE_EXTENSION_ID, ...extraIds.filter((id) => id !== STORE_EXTENSION_ID)];
  const manifest = {
    name: NATIVE_HOST_NAME,
    description: 'Brisktab Native Messaging Host',
    path: wrapper,
    type: 'stdio',
    allowed_origins: ids.map((id) => `chrome-extension://${id}/`),
  };
  for (const t of targets) {
    fs.mkdirSync(t.dir, { recursive: true });
    fs.writeFileSync(path.join(t.dir, `${NATIVE_HOST_NAME}.json`), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  }
  return targets.map((t) => t.browser);
}

function registeredBrowsers() {
  return getNativeMessagingDirs()
    .filter((t) => fs.existsSync(path.join(t.dir, `${NATIVE_HOST_NAME}.json`)))
    .map((t) => t.browser);
}

// ---------------------------------------------------------------------------
// Agents. Each is found by a folder or command it leaves behind; setup only changes the
// ones found, and only Brisktab's own entry in them.

function onPath(cmd) {
  const exts = process.platform === 'win32' ? ['.cmd', '.exe', ''] : [''];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    for (const ext of exts) {
      const p = path.join(dir, cmd + ext);
      if (dir && fs.existsSync(p)) return p;
    }
  }
  return null;
}

function jsonClient(name, configFile, detectPath) {
  return {
    name,
    file: configFile,
    found: () => fs.existsSync(detectPath),
    isAdded: () => Boolean(readJson(configFile)?.mcpServers?.[SERVER_NAME]),
    add(entry) {
      const cfg = fs.existsSync(configFile) ? readJson(configFile) : {};
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
        throw new Error(`${tilde(configFile)} isn't plain JSON, so it was left alone`);
      }
      cfg.mcpServers = { ...(cfg.mcpServers || {}), [SERVER_NAME]: entry };
      fs.mkdirSync(path.dirname(configFile), { recursive: true });
      fs.writeFileSync(configFile, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
    },
    remove() {
      const cfg = readJson(configFile);
      if (!cfg?.mcpServers?.[SERVER_NAME]) return false;
      delete cfg.mcpServers[SERVER_NAME];
      fs.writeFileSync(configFile, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
      return true;
    },
  };
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function agentClients(forcePlugin) {
  const h = home();
  const pluginDir = path.join(h, '.gemini', 'config', 'plugins', SERVER_NAME);
  const claudeDesktopDir =
    process.platform === 'darwin'
      ? path.join(h, 'Library', 'Application Support', 'Claude')
      : process.platform === 'win32'
        ? path.join(process.env.APPDATA || path.join(h, 'AppData', 'Roaming'), 'Claude')
        : path.join(h, '.config', 'Claude');

  return [
    {
      name: 'Antigravity',
      file: pluginDir,
      found: () => forcePlugin || fs.existsSync(path.join(h, '.gemini', 'antigravity')) || fs.existsSync(path.join(h, '.gemini', 'config')),
      isAdded: () => fs.existsSync(path.join(pluginDir, 'plugin.json')),
      add(entry, root) {
        fs.rmSync(pluginDir, { recursive: true, force: true });
        fs.cpSync(path.join(root, 'antigravity-plugin'), pluginDir, { recursive: true });
        // Wire exact absolute paths for the local machine.
        fs.writeFileSync(
          path.join(pluginDir, 'mcp_config.json'),
          JSON.stringify({ mcpServers: { [SERVER_NAME]: entry } }, null, 2) + '\n',
          'utf8'
        );
      },
      remove() {
        if (!fs.existsSync(pluginDir)) return false;
        fs.rmSync(pluginDir, { recursive: true, force: true });
        return true;
      },
    },
    {
      name: 'Claude Code',
      file: 'its user settings',
      found: () => Boolean(onPath('claude')),
      isAdded: () => spawnSync(onPath('claude'), ['mcp', 'get', SERVER_NAME], { encoding: 'utf8' }).status === 0,
      add(entry) {
        const claude = onPath('claude');
        spawnSync(claude, ['mcp', 'remove', '--scope', 'user', SERVER_NAME], { encoding: 'utf8' });
        const env = Object.entries(entry.env || {}).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
        const r = spawnSync(
          claude,
          ['mcp', 'add', '--scope', 'user', ...env, SERVER_NAME, '--', entry.command, ...entry.args],
          { encoding: 'utf8' }
        );
        if (r.status !== 0) throw new Error((r.stderr || r.stdout || 'claude mcp add failed').trim());
      },
      remove() {
        const claude = onPath('claude');
        if (!claude) return false;
        return spawnSync(claude, ['mcp', 'remove', '--scope', 'user', SERVER_NAME], { encoding: 'utf8' }).status === 0;
      },
    },
    jsonClient('Cursor', path.join(h, '.cursor', 'mcp.json'), path.join(h, '.cursor')),
    jsonClient('Claude Desktop', path.join(claudeDesktopDir, 'claude_desktop_config.json'), claudeDesktopDir),
    jsonClient('Windsurf', path.join(h, '.codeium', 'windsurf', 'mcp_config.json'), path.join(h, '.codeium', 'windsurf')),
    jsonClient('Gemini CLI', path.join(h, '.gemini', 'settings.json'), path.join(h, '.gemini', 'settings.json')),
  ];
}

async function confirm(question) {
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(question)).trim().toLowerCase();
    return answer === '' || answer === 'y' || answer === 'yes';
  } finally {
    rl.close();
  }
}

// ---------------------------------------------------------------------------
// The running bridge.

function checkDaemonHealth(port) {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}/health`, { timeout: 1200 }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        try {
          resolve({ running: true, data: JSON.parse(body) });
        } catch {
          resolve({ running: true, data: null });
        }
      });
    });
    req.on('error', () => resolve({ running: false, data: null }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ running: false, data: null });
    });
  });
}

/** Stop a running bridge. Its clients (agents, Chrome's host) start a fresh one on their own. */
function stopDaemon(health) {
  const pid = health.data?.pid;
  if (!Number.isInteger(pid) || process.platform === 'win32') return false;
  // /health is unauthenticated, so make sure the pid really is a Brisktab bridge before
  // signalling it.
  const ps = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' });
  if (ps.status !== 0 || !ps.stdout.includes('bridge-daemon.mjs')) return false;
  try {
    process.kill(pid, 'SIGTERM');
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Commands.

async function runSetup(args) {
  const cfg = ensureBridgeConfig();
  const root = installApp();
  const nodePath = stableNodePath();
  const entry = mcpEntry(nodePath, root);
  const rows = [];

  rows.push(['ok', 'Bridge', RUNNING_FROM_PACKAGE_CACHE ? `installed in ${tilde(root)}` : `runs from ${tilde(root)}`]);

  const browsers = registerNativeMessaging(nodePath, root, args.extensionIds);
  const native = browsers.length > 0;
  rows.push(
    native
      ? ['ok', 'Chrome', `connects by itself (${browsers.join(', ')})`]
      : ['--', 'Chrome', process.platform === 'win32' ? 'connect with the token below' : 'no Chromium browser found; connect with the token below']
  );

  const health = await checkDaemonHealth(cfg.wsPort);
  if (health.running && health.data?.appVersion !== PKG.version) {
    if (stopDaemon(health)) {
      rows.push(['ok', 'Old bridge', `stopped (${health.data?.appVersion || 'older version'}); the new one starts when needed`]);
    } else {
      rows.push(['!!', 'Old bridge', 'still running an older version: restart your computer, or stop it, to load this one']);
    }
  }

  const found = agentClients(args.forcePlugin).filter((c) => c.found());
  const manual = [];
  if (!args.agents) {
    manual.push(...found);
  } else if (found.length > 0) {
    const names = found.map((c) => c.name).join(', ');
    const ok = args.yes || (await confirm(`\nFound ${names}. Add Brisktab to ${found.length === 1 ? 'it' : 'them'}? [Y/n] `));
    for (const c of found) {
      if (!ok) {
        manual.push(c);
        continue;
      }
      try {
        c.add(entry, root);
        rows.push(['ok', c.name, `added (${tilde(c.file)})`]);
      } catch (err) {
        rows.push(['!!', c.name, err.message]);
        manual.push(c);
      }
    }
  }

  console.log(`\nBrisktab ${PKG.version}\n`);
  const width = Math.max(...rows.map((r) => r[1].length));
  for (const [mark, label, text] of rows) console.log(`  ${mark === 'ok' ? '✓' : mark === '!!' ? '!' : '–'} ${label.padEnd(width)}  ${text}`);

  if (found.length === 0 || manual.length > 0) {
    console.log(`\nTo use Brisktab from ${manual.length ? manual.map((c) => c.name).join(', ') + ' or another' : 'your'} MCP client, add this server to its MCP settings:`);
    console.log(JSON.stringify({ mcpServers: { [SERVER_NAME]: entry } }, null, 2).replace(/^/gm, '  '));
  }

  console.log('\nNext:');
  console.log(`  1. Add the extension, if you haven't: ${STORE_URL}`);
  if (native) {
    console.log('     It connects by itself within about 15 seconds.');
  } else {
    console.log('     Click its toolbar icon, paste this token under "Connect Brisktab" and click Connect:');
    console.log(`     ${cfg.token}`);
  }
  console.log('  2. Restart your agent, then ask it: "List my open Chrome tabs."');
  console.log(`\nCheck everything: npx brisktab doctor. Remove everything: npx brisktab uninstall.\n`);
}

async function runDoctor(args) {
  const cfg = ensureBridgeConfig();
  const health = await checkDaemonHealth(cfg.wsPort);
  const browsers = registeredBrowsers();
  const lines = [
    ['Node.js', process.version],
    ['Brisktab', `${PKG.version} (${tilde(RUNNING_FROM_PACKAGE_CACHE && fs.existsSync(appDir()) ? appDir() : SOURCE_ROOT)})`],
    ['Config', tilde(getBridgeConfigPath())],
    ['Bridge address', `ws://${cfg.wsHost}:${cfg.wsPort}`],
    [
      'Bridge',
      health.running
        ? `running ${health.data?.appVersion || '(older version)'}, ${health.data?.connectedExtensionCount ?? '?'} browser(s) connected, ${health.data?.activeSessions ?? '?'} agent session(s)`
        : 'stopped (your agent, or Chrome, starts it when needed)',
    ],
    ['Native messaging', browsers.length ? `registered for ${browsers.join(', ')}` : 'not registered (run setup, or connect with the token)'],
  ];
  for (const c of agentClients(args.forcePlugin).filter((c) => c.found())) {
    let added = false;
    try {
      added = c.isAdded();
    } catch {
      // treat unreadable settings as not added
    }
    lines.push([c.name, added ? 'Brisktab added' : 'found, Brisktab not added (run setup)']);
  }
  const width = Math.max(...lines.map((l) => l[0].length));
  console.log('\nBrisktab doctor\n');
  for (const [k, v] of lines) console.log(`  ${k.padEnd(width)}  ${v}`);
  console.log('');
}

async function runUninstall(args) {
  const cfg = ensureBridgeConfig();
  const done = [];
  const health = await checkDaemonHealth(cfg.wsPort);
  if (health.running && stopDaemon(health)) done.push('Stopped the bridge');

  for (const t of getNativeMessagingDirs()) {
    const f = path.join(t.dir, `${NATIVE_HOST_NAME}.json`);
    if (fs.existsSync(f)) {
      fs.rmSync(f);
      done.push(`Removed native messaging for ${t.browser}`);
    }
  }
  for (const c of agentClients(false).filter((c) => c.found())) {
    try {
      if (c.remove()) done.push(`Removed Brisktab from ${c.name}`);
    } catch (err) {
      done.push(`Couldn't remove Brisktab from ${c.name}: ${err.message}`);
    }
  }
  fs.rmSync(getConfigDir(), { recursive: true, force: true });
  done.push(`Deleted ${tilde(getConfigDir())} (token, settings and installed bridge)`);

  console.log('\nBrisktab uninstalled\n');
  for (const d of done) console.log(`  ✓ ${d}`);
  console.log('\nTo finish, remove the extension: right-click its toolbar icon and choose "Remove from Chrome".\n');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.command === 'doctor') return runDoctor(args);
  if (args.command === 'uninstall') return runUninstall(args);
  return runSetup(args);
}

main().catch((err) => {
  console.error(`Setup error: ${err.message}`);
  process.exit(1);
});

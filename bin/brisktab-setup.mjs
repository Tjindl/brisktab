#!/usr/bin/env node
/**
 * Brisktab setup, agents, doctor and uninstall.
 *
 * Usage:
 *   npx brisktab setup        # install the bridge, connect Chrome, choose which AI apps can use it
 *   npx brisktab agents       # change which AI apps can use Chrome
 *   npx brisktab config       # print the MCP entry for an app setup doesn't know
 *   npx brisktab doctor       # check that everything is in place
 *   npx brisktab uninstall    # remove everything setup added
 *
 * From a clone the same commands are `npm run setup`, `npm run doctor` and
 * `node bin/brisktab-setup.mjs <command>`; a clone runs in place instead of being copied.
 *
 * Options:
 *   --agents LIST         Give exactly these apps access, without asking: ids separated by
 *                         commas (antigravity, claude-code, cursor, claude-desktop, windsurf,
 *                         gemini-cli), or "all" or "none"
 *   --yes, -y             Same as --agents all
 *   --no-agents           Leave every app's settings as they are
 *   --no-wait             Don't wait for the extension to connect
 *   --extension-id ID     Also allow this extension ID (an unpacked copy) to connect; repeatable
 *   --install-plugin      Offer Antigravity even if it wasn't found
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  ensureBridgeConfig,
  getBridgeConfigPath,
  getConfigDir,
  lastBridgeError,
  NATIVE_HOST_NAME,
  STORE_EXTENSION_ID,
  STORE_URL,
} from '../server/protocol.mjs';
import { colors, checklist, waitFor, listNames } from './lib/ui.mjs';

export { STORE_EXTENSION_ID, STORE_URL };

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

const COMMANDS = ['setup', 'agents', 'config', 'doctor', 'uninstall'];

function parseArgs(argv) {
  // agents: undefined = ask (or leave alone without a terminal), false = leave alone,
  // 'all' / 'none' / [ids] = exactly this set.
  const args = { command: 'setup', agents: undefined, wait: true, extensionIds: [], forcePlugin: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (COMMANDS.includes(a)) args.command = a;
    else if (a === 'help' || a === '--help' || a === '-h') args.command = 'help';
    else if (a === '--version' || a === '-v') args.command = 'version';
    else if (a === '--doctor') args.command = 'doctor';
    else if (a === '--yes' || a === '-y') args.agents = 'all';
    else if (a === '--no-agents') args.agents = false;
    else if (a === '--no-wait') args.wait = false;
    else if (a === '--install-plugin') args.forcePlugin = true;
    else if ((a === '--agents' && argv[i + 1]) || a.startsWith('--agents=')) {
      const v = (a.startsWith('--agents=') ? a.slice(9) : argv[++i]).trim().toLowerCase();
      args.agents = v === 'all' || v === 'none' ? v : v.split(',').map((s) => s.trim()).filter(Boolean);
    } else if (a === '--extension-id' && argv[i + 1]) args.extensionIds.push(argv[++i].trim());
    else throw new Error(`Unknown option "${a}". Commands: ${COMMANDS.join(', ')}. See npx brisktab --help.`);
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

/**
 * What AI apps run. Outside Windows it's a launcher in ~/.brisktab that finds Node again if it
 * moved, so updating Node (nvm, fnm, Homebrew) doesn't silently break every app's Brisktab.
 */
function mcpEntry(nodePath, root) {
  const script = path.join(root, 'bin', 'brisktab-mcp.mjs');
  const entry =
    process.platform === 'win32'
      ? { command: nodePath, args: [script] }
      : { command: writeLauncher(mcpLauncher(), nodePath, script, { report: 'stderr' }), args: [] };
  if (process.env.BRISKTAB_HOME) entry.env = { BRISKTAB_HOME: getConfigDir() };
  return entry;
}

const mcpLauncher = () => path.join(getConfigDir(), 'mcp');

/** A native message (4-byte length, then JSON) as printf arguments, for a launcher that can't run Node. */
function nativeMessagePrintf(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32LE(body.length, 0);
  const octal = [...len].map((b) => '\\' + b.toString(8).padStart(3, '0')).join('');
  return `printf '${octal}'; printf '%s' ${shQuote(body.toString('utf8'))}`;
}

/**
 * Write a launcher that runs `script` with Node. It tries the Node setup ran with, then other
 * installs of Node 18 or newer (PATH, Homebrew, Volta, fnm, the newest nvm version), so it keeps
 * working after Node moves. If there's none, it says so: on stderr for apps, and as a native
 * message for Chrome, which shows it in the extension.
 */
function writeLauncher(file, nodePath, script, { report }) {
  const missing =
    `Brisktab can't find Node.js 18 or newer (it was at ${nodePath}). Install Node.js, then run npx brisktab setup in a terminal.`;
  const lines = [
    '#!/bin/sh',
    '# Written by npx brisktab setup.',
    ...(process.env.BRISKTAB_HOME ? [`BRISKTAB_HOME=${shQuote(getConfigDir())}; export BRISKTAB_HOME`] : []),
    `NODE=${shQuote(nodePath)}`,
    'usable() { [ -n "$1" ] && [ -x "$1" ] && "$1" -e \'process.exit(+process.versions.node.split(".")[0] >= 18 ? 0 : 1)\' 2>/dev/null; }',
    'find_node() {',
    '  for c in "$(command -v node 2>/dev/null)" /opt/homebrew/bin/node /usr/local/bin/node "$HOME/.volta/bin/node" "$HOME/.local/share/fnm/aliases/default/bin/node"; do',
    '    if usable "$c"; then echo "$c"; return; fi',
    '  done',
    '  best=""',
    '  for c in "$HOME"/.nvm/versions/node/*/bin/node; do if usable "$c"; then best="$c"; fi; done',
    '  echo "$best"',
    '}',
    '[ -x "$NODE" ] || NODE=$(find_node)',
    'if [ -z "$NODE" ]; then',
    report === 'native'
      ? `  ${nativeMessagePrintf({ type: 'host_error', code: 'node_missing', message: missing })}`
      : `  echo ${shQuote(missing)} >&2`,
    '  exit 1',
    'fi',
    `exec "$NODE" ${shQuote(script)} "$@"`,
  ];
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, lines.join('\n') + '\n', { mode: 0o755 });
  fs.chmodSync(file, 0o755);
  return file;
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
  // wrapper names Node by absolute path, and looks for it if it moved.
  const wrapper = writeLauncher(nativeHostWrapper(), nodePath, path.join(root, 'bin', 'brisktab-native-host.mjs'), { report: 'native' });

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

// Apps that load (and drop) Brisktab by themselves when setup changes their settings while they're
// open, so they need no restart. Checked by running each with a throwaway home and watching for the
// Brisktab process: Cursor 2.6 starts it within seconds; Antigravity 2.42 only on its next start.
// Apps nobody has checked stay off the list, so they're still told to restart.
const LOADS_CHANGES_LIVE = new Set(['Cursor']);
const needRestart = (names) => names.filter((n) => !LOADS_CHANGES_LIVE.has(n));
const restartIfOpen = (names) => `${listNames(names)} if ${names.length === 1 ? "it's" : "they're"} open`;

function jsonClient(name, configFile, detectPath) {
  return {
    name,
    file: configFile,
    found: () => fs.existsSync(detectPath),
    isAdded: () => Boolean(readJson(configFile)?.mcpServers?.[SERVER_NAME]),
    entry: () => readJson(configFile)?.mcpServers?.[SERVER_NAME] || null,
    add(entry) {
      const cfg = fs.existsSync(configFile) ? readJson(configFile) : {};
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
        throw new Error(`${tilde(configFile)} isn't plain JSON, so it was left alone`);
      }
      // Merging into anything but an object would mangle what's there (a list becomes "0": ...).
      const servers = cfg.mcpServers ?? {};
      if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
        throw new Error(`${tilde(configFile)} has an "mcpServers" that isn't a set of named servers, so it was left alone`);
      }
      cfg.mcpServers = { ...servers, [SERVER_NAME]: entry };
      writeConfig(configFile, cfg);
    },
    remove() {
      const cfg = readJson(configFile);
      if (!cfg?.mcpServers?.[SERVER_NAME]) return false;
      delete cfg.mcpServers[SERVER_NAME];
      writeConfig(configFile, cfg);
      return true;
    },
  };
}

/** Write an app's settings file in place (through a symlink, as dotfile setups use). */
function writeConfig(file, cfg) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  } catch (err) {
    if (!['EACCES', 'EPERM', 'EROFS'].includes(err?.code)) throw err;
    const why = err.code === 'EROFS' ? 'it is on a read-only disk' : 'no permission to write it';
    throw new Error(`${tilde(file)} can't be changed (${why}), so it was left alone`);
  }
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
      entry: () => readJson(path.join(pluginDir, 'mcp_config.json'))?.mcpServers?.[SERVER_NAME] || null,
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

const agentId = (name) => name.toLowerCase().replace(/\s+/g, '-');

function hasAccess(client) {
  try {
    return client.isAdded();
  } catch {
    return false; // unreadable settings count as no access
  }
}

/** The apps the user wants to have access, as booleans parallel to `found`; null = leave alone. */
async function chooseAgents(found, current, args) {
  if (args.agents === false || found.length === 0) return null;
  if (args.agents === 'all') return found.map(() => true);
  if (args.agents === 'none') return found.map(() => false);
  if (Array.isArray(args.agents)) {
    const known = agentClients(true).map((c) => agentId(c.name));
    for (const id of args.agents) {
      if (!known.includes(id)) throw new Error(`Unknown app "${id}". Use one of: ${known.join(', ')}.`);
      if (!found.some((c) => agentId(c.name) === id)) {
        throw new Error(`${id} isn't installed on this computer. Found: ${found.map((c) => agentId(c.name)).join(', ')}.`);
      }
    }
    return found.map((c) => args.agents.includes(agentId(c.name)));
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) return null;
  return checklist({
    question: 'Which AI apps can use Chrome?',
    items: found.map((c, i) => ({ label: c.name, checked: current[i], note: current[i] ? 'has access' : '' })),
  });
}

/** Add Brisktab to each wanted app and remove it from each unwanted one that had it. */
function applyAgents(found, current, wanted, entry, root) {
  const result = { added: [], removed: [], kept: [], failed: [] };
  found.forEach((c, i) => {
    try {
      if (wanted[i]) {
        c.add(entry, root); // refreshes an existing entry too, e.g. after an update
        (current[i] ? result.kept : result.added).push(c.name);
      } else if (current[i]) {
        c.remove();
        result.removed.push(c.name);
      }
    } catch (err) {
      result.failed.push([c.name, err.message]);
    }
  });
  return result;
}

function printAgentResult(c, r) {
  const verb = (names, one, many) => (names.length === 1 ? one : many);
  if (r.added.length) console.log(`  ${c.green('✓')} ${listNames(r.added)} can now use Chrome`);
  if (r.kept.length) console.log(`  ${c.green('✓')} ${listNames(r.kept)} ${verb(r.kept, 'has', 'have')} access`);
  if (r.removed.length) console.log(`  ${c.green('✓')} ${listNames(r.removed)} no longer ${verb(r.removed, 'has', 'have')} access`);
  for (const [name, msg] of r.failed) console.log(`  ${c.yellow('!')} ${name}: ${msg}. Add it by hand: ${c.bold('npx brisktab config')}`);
}

/** Where agents should run Brisktab from: the stable install, or the clone itself. */
function agentRoot() {
  if (!RUNNING_FROM_PACKAGE_CACHE) return SOURCE_ROOT;
  return fs.existsSync(path.join(appDir(), 'bin', 'brisktab-mcp.mjs')) ? appDir() : installApp();
}

const extensionConnected = async (port) => (await checkDaemonHealth(port)).data?.connectedExtensionCount > 0;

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait until check() is true, for up to ms. */
async function pollUntil(check, ms) {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(200)) if (await check()) return true;
  return false;
}

/**
 * Stop a running bridge, and return once it has. Its clients (agents, Chrome's host) start a
 * fresh one on their own.
 */
async function stopDaemon(health) {
  const pid = health.data?.pid;
  if (!Number.isInteger(pid) || process.platform === 'win32') return false;
  // /health is unauthenticated, so make sure the pid really is a Brisktab bridge before
  // signalling it.
  const ps = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' });
  if (ps.status !== 0 || !ps.stdout.includes('bridge-daemon.mjs')) return false;
  const running = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err.code === 'EPERM';
    }
  };
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return false;
  }
  // A bridge from 1.7.1 or older never finishes stopping while Chrome is open (it waits for
  // Chrome's connection to end), and it keeps Chrome to itself meanwhile: end it.
  if (await pollUntil(() => !running(), 2000)) return true;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // it stopped just now
  }
  return pollUntil(() => !running(), 2000);
}

// ---------------------------------------------------------------------------
// Commands.

async function runSetup(args) {
  const c = colors();
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const cfg = ensureBridgeConfig();
  const root = installApp();
  const nodePath = stableNodePath();
  const entry = mcpEntry(nodePath, root);

  console.log(`\n  ${c.bold('Brisktab')} ${c.dim(PKG.version)}\n`);
  console.log(`  ${c.green('✓')} Bridge installed   ${c.dim(tilde(root))}`);

  const browsers = registerNativeMessaging(nodePath, root, args.extensionIds);
  const native = browsers.length > 0;
  if (native) console.log(`  ${c.green('✓')} Browsers ready     ${c.dim(listNames(browsers))}`);
  else console.log(`  ${c.yellow('–')} ${process.platform === 'win32' ? 'On Windows the extension connects with a token (below)' : 'No Chromium browser found; the extension connects with a token (below)'}`);

  const health = await checkDaemonHealth(cfg.wsPort);
  let restarted = false;
  if (health.running && health.data?.appVersion !== PKG.version) {
    restarted = await stopDaemon(health);
    if (restarted) console.log(`  ${c.green('✓')} Restarted the bridge on ${PKG.version}`);
    else console.log(`  ${c.yellow('!')} A bridge from an older version is still running. Restart your computer to load ${PKG.version}.`);
  }
  // Chrome's native host reaches the new bridge by itself, a second or two after the old one goes.
  const chromeWasConnected = restarted && health.data?.connectedExtensionCount > 0;
  console.log('');

  // Which AI apps get access.
  const found = agentClients(args.forcePlugin).filter((cl) => cl.found());
  const current = found.map(hasAccess);
  let wanted = await chooseAgents(found, current, args);
  // With no choice to apply (no terminal, no --agents), who has access stays as it is, but their
  // entries are refreshed: one from an older version names a Node path that an update removes.
  if (!wanted && args.agents !== false && current.some(Boolean)) wanted = current.slice();
  let withAccess = found.filter((_, i) => current[i]).map((cl) => cl.name);
  let changed = [];
  if (wanted) {
    const r = applyAgents(found, current, wanted, entry, root);
    printAgentResult(c, r);
    withAccess = [...r.added, ...r.kept];
    changed = [...r.added, ...r.removed];
    if (!withAccess.length && !r.failed.length) console.log(`  ${c.yellow('–')} No AI app has access yet`);
  } else if (found.length === 0) {
    console.log(`  ${c.yellow('–')} No AI apps found. For another app, run ${c.bold('npx brisktab config')}`);
  } else if (withAccess.length) {
    console.log(`  ${c.green('✓')} ${listNames(withAccess)} ${withAccess.length === 1 ? 'has' : 'have'} access`);
  } else {
    console.log(`  ${c.yellow('–')} Found ${listNames(found.map((cl) => cl.name))}. Choose which can use Chrome: ${c.bold('npx brisktab agents')}`);
  }
  console.log('');

  // The extension.
  let connected = !native; // with a token, connecting is the user's next step, not a wait
  if (!native) {
    console.log(`  ${c.yellow('–')} Add the extension: ${STORE_URL}`);
    console.log(`    Then click its icon and paste this token under Connect Brisktab:`);
    console.log(`    ${c.bold(cfg.token)}`);
  } else if (await extensionConnected(cfg.wsPort)) {
    connected = true;
    console.log(`  ${c.green('✓')} Extension connected`);
  } else if (chromeWasConnected && args.wait && (await pollUntil(() => extensionConnected(cfg.wsPort), 10000))) {
    connected = true;
    console.log(`  ${c.green('✓')} Extension connected`);
  } else if (chromeWasConnected) {
    // It was connected to the old bridge a moment ago, so it is added: don't send them to the store.
    console.log(`  ${c.yellow('–')} Chrome reconnects to the new bridge by itself. To check: ${c.bold('npx brisktab doctor')}`);
  } else if (interactive && args.wait) {
    const outcome = await waitFor({
      label: 'Waiting for the Brisktab extension…',
      hint: `Not added yet? ${STORE_URL}`,
      check: () => extensionConnected(cfg.wsPort),
    });
    connected = outcome === 'done';
    if (connected) console.log(`  ${c.green('✓')} Extension connected`);
    else console.log(`  ${c.yellow('–')} Extension not connected yet. Add it and it connects by itself:\n    ${STORE_URL}`);
  } else {
    console.log(`  ${c.yellow('–')} Add the extension and it connects by itself: ${STORE_URL}`);
  }

  // What to do next, in one line.
  const restart = needRestart(changed.filter((n) => withAccess.includes(n)));
  const ask = '"List my open Chrome tabs."';
  console.log('');
  const added = connected || chromeWasConnected;
  const lead = added ? `${c.bold("You're set.")} ` : `${c.bold('Once the extension is added,')} `;
  const cap = (s) => (added ? s[0].toUpperCase() + s.slice(1) : s);
  if (restart.length) console.log(`  ${lead}${cap('restart')} ${restartIfOpen(restart)}, then ask: ${ask}`);
  else if (withAccess.length) console.log(`  ${lead}${cap('ask')} ${listNames(withAccess)}: ${ask}`);
  console.log('');
  console.log(c.dim(`  Change which apps have access   npx brisktab agents`));
  console.log(c.dim(`  Use an app that isn't listed    npx brisktab config`));
  console.log('');
}

async function runAgents(args) {
  const c = colors();
  const root = agentRoot();
  const entry = mcpEntry(stableNodePath(), root);
  const found = agentClients(args.forcePlugin).filter((cl) => cl.found());

  console.log(`\n  ${c.bold('Brisktab')} ${c.dim('AI app access')}\n`);
  if (found.length === 0) {
    console.log('  No AI apps found on this computer. To use Brisktab from another app,');
    console.log('  add this to its MCP settings:\n');
    printConfig(entry);
    return;
  }

  const current = found.map(hasAccess);
  const wanted = await chooseAgents(found, current, args);
  if (!wanted) {
    const width = Math.max(...found.map((cl) => cl.name.length));
    found.forEach((cl, i) => console.log(`  ${current[i] ? c.green('✓') : c.dim('–')} ${cl.name.padEnd(width)}  ${current[i] ? 'has access' : c.dim('no access')}`));
    const ids = found.map((cl) => agentId(cl.name)).join(',');
    console.log(c.dim(`\n  To change it, run this in a terminal, or: npx brisktab agents --agents ${ids}\n`));
    return;
  }

  const r = applyAgents(found, current, wanted, entry, root);
  const changed = [...r.added, ...r.removed];
  if (!changed.length && !r.failed.length) {
    console.log(`  ${c.green('✓')} No change. ${r.kept.length ? `${listNames(r.kept)} ${r.kept.length === 1 ? 'has' : 'have'} access.` : 'No AI app has access.'}\n`);
    return;
  }
  printAgentResult(c, { ...r, kept: [] });
  const restart = needRestart(changed);
  if (restart.length) console.log(`\n  Restart ${restartIfOpen(restart)}, so the change takes effect.`);
  console.log('');
}

function printConfig(entry) {
  console.log(JSON.stringify({ mcpServers: { [SERVER_NAME]: entry } }, null, 2).replace(/^/gm, '  '));
  console.log('');
}

async function runConfig() {
  const c = colors();
  const entry = mcpEntry(stableNodePath(), agentRoot());
  console.log(`\n  ${c.bold('Brisktab')} ${c.dim('MCP settings for any app')}\n`);
  console.log('  Add this to the app\'s MCP settings, then restart the app:\n');
  printConfig(entry);
}

async function runDoctor(args) {
  const c = colors();
  const cfg = ensureBridgeConfig();
  const health = await checkDaemonHealth(cfg.wsPort);
  const browsers = registeredBrowsers();
  const status = health.data || {};
  const exts = status.extensions || [];
  const apps = [...new Set((status.sessions || []).map((s) => s.name).filter(Boolean))];
  const problems = []; // [what's wrong, how to fix it]
  if (nodeTooOld()) {
    problems.push([`Node.js ${process.versions.node} is too old: Brisktab needs ${MIN_NODE} or newer`, 'Install a current Node.js from https://nodejs.org, then run npx brisktab setup']);
  }

  const lines = [
    ['Node.js', process.versions.node],
    ['Brisktab', `${PKG.version} (${tilde(RUNNING_FROM_PACKAGE_CACHE && fs.existsSync(appDir()) ? appDir() : SOURCE_ROOT)})`],
    ['Config', tilde(getBridgeConfigPath())],
    ['Bridge address', `ws://${cfg.wsHost}:${cfg.wsPort}`],
  ];
  if (health.running) {
    const sessions = status.activeSessions ?? 0;
    lines.push(['Bridge', `running ${status.appVersion || '(older version)'}, ${sessions} app session${sessions === 1 ? '' : 's'}${apps.length ? ` (${listNames(apps)})` : ''}`]);
    if (status.appVersion !== PKG.version) problems.push([`The running bridge is ${status.appVersion || 'an older version'}, not ${PKG.version}`, 'npx brisktab setup']);
  } else {
    const why = lastBridgeError();
    lines.push(['Bridge', why ? 'stopped, and its last start failed (below)' : 'stopped (an AI app, or Chrome, starts it when needed)']);
    if (why) problems.push([`The bridge won't start: ${why}`, '']);
  }
  if (exts.length) {
    for (const e of exts) {
      lines.push(['Extension', `${e.meta?.browserName || 'Chrome'}${e.meta?.version ? `, extension ${e.meta.version}` : ''}, over ${e.transport === 'native' ? 'native messaging' : 'the token'}`]);
    }
    // Each release ships the extension and this package at the same version.
    for (const v of new Set(exts.map((e) => e.meta?.version).filter(Boolean))) {
      const order = compareVersions(v, PKG.version);
      if (order < 0) {
        problems.push([
          `The Chrome extension is ${v}, older than Brisktab ${PKG.version}`,
          'quit Chrome and open it again, or open chrome://extensions, turn on Developer mode and click Update. The Web Store can take a day to offer a new release',
        ]);
      } else if (order > 0) {
        problems.push([`Brisktab ${PKG.version} is older than the Chrome extension (${v})`, 'npx brisktab@latest setup']);
      }
    }
  } else {
    lines.push(['Extension', health.running ? 'not connected' : 'not connected (the bridge is stopped)']);
    if (health.running) problems.push(["The extension isn't connected", `open Chrome and check Brisktab is added and turned on: ${STORE_URL}`]);
  }
  lines.push(['Native messaging', browsers.length ? `registered for ${browsers.join(', ')}` : 'not registered']);
  // The launchers find Node again if it moved, but setup should record the new one.
  for (const launcher of [mcpLauncher(), nativeHostWrapper()]) {
    const m = fs.existsSync(launcher) && /^NODE='((?:[^']|'\\'')*)'$/m.exec(fs.readFileSync(launcher, 'utf8'));
    const recorded = m && m[1].replace(/'\\''/g, "'");
    if (recorded && !fs.existsSync(recorded)) {
      problems.push([`Node.js moved: Brisktab was set up with ${recorded}, which is gone. It uses another Node 18+ it finds for now`, 'npx brisktab setup']);
      break;
    }
  }
  if (!browsers.length && process.platform !== 'win32') problems.push(["Chrome can't start the bridge for the extension", 'npx brisktab setup']);

  let withAccess = 0;
  for (const cl of agentClients(args.forcePlugin).filter((cl) => cl.found())) {
    const added = hasAccess(cl);
    if (added) withAccess++;
    let command = '';
    try {
      command = added ? cl.entry?.()?.command || '' : '';
    } catch {
      // unreadable settings were already counted as no access
    }
    const gone = typeof command === 'string' && path.isAbsolute(command) && !fs.existsSync(command);
    lines.push([cl.name, !added ? 'no access' : gone ? "has access, but can't start Brisktab" : 'has access']);
    if (gone) problems.push([`${cl.name} starts Brisktab with ${command}, which is gone (Node.js was updated or moved)`, 'npx brisktab setup']);
  }
  if (withAccess === 0) problems.push(['No AI app has access', 'npx brisktab agents']);

  const width = Math.max(...lines.map((l) => l[0].length));
  console.log(`\n  ${c.bold('Brisktab doctor')}\n`);
  for (const [k, v] of lines) console.log(`  ${c.dim(k.padEnd(width))}  ${v}`);
  console.log('');
  if (!problems.length) console.log(`  ${c.green('✓')} Everything is in place.\n`);
  for (const [what, fix] of problems) console.log(`  ${c.yellow('!')} ${what}${fix ? `\n    ${c.dim('Fix:')} ${fix}` : ''}\n`);
}

async function runUninstall(args) {
  const cfg = ensureBridgeConfig();
  const done = [];
  const health = await checkDaemonHealth(cfg.wsPort);
  if (health.running && (await stopDaemon(health))) done.push('Stopped the bridge');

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

/** -1, 0 or 1, comparing versions such as 1.7.1 and 1.10.0 part by part. */
function compareVersions(a, b) {
  const x = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const y = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0) ? -1 : 1;
  }
  return 0;
}

// The launchers setup writes skip a Node older than this (see writeLauncher), as package.json says.
const MIN_NODE = 18;
const nodeTooOld = () => Number(process.versions.node.split('.')[0]) < MIN_NODE;

function printHelp() {
  const ids = agentClients(true).map((cl) => agentId(cl.name)).join(', ');
  console.log(`
  Brisktab ${PKG.version}: lets your AI apps use Chrome.

  npx brisktab setup       Set up or update, and choose which AI apps can use Chrome
  npx brisktab agents      Change which AI apps can use Chrome
  npx brisktab config      Print the MCP settings for an app setup doesn't list
  npx brisktab doctor      Check that everything is in place, and how to fix what isn't
  npx brisktab uninstall   Remove everything setup added

  For setup and agents:
    --agents <apps>   Give exactly these apps access: all, none, or a list such as cursor,claude-code
                      (${ids})
    --no-agents       Leave apps as they are
    --no-wait         Don't wait for the extension to connect (setup)
`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.command === 'help') return printHelp();
  if (args.command === 'version') return console.log(PKG.version);
  // Setting up on an older Node would end in launchers that refuse it: every app would fail later.
  if ((args.command === 'setup' || args.command === 'agents') && nodeTooOld()) {
    throw new Error(
      `Brisktab needs Node.js ${MIN_NODE} or newer, and this is ${process.versions.node}. ` +
        'Install a current Node.js from https://nodejs.org (with nvm: nvm install --lts), then run npx brisktab setup again.'
    );
  }
  if (args.command === 'doctor') return runDoctor(args);
  if (args.command === 'uninstall') return runUninstall(args);
  if (args.command === 'agents') return runAgents(args);
  if (args.command === 'config') return runConfig();
  return runSetup(args);
}

main().catch((err) => {
  console.error(`Setup error: ${err.message}`);
  process.exit(1);
});

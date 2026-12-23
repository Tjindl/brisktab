#!/usr/bin/env node
/**
 * Brisktab Setup & Doctor CLI.
 *
 * Usage:
 *   node bin/brisktab-setup.mjs                    # Initialize config & print quickstart
 *   node bin/brisktab-setup.mjs --extension-id ID  # Register Chrome Native Messaging manifest
 *   node bin/brisktab-setup.mjs --install-plugin   # Install Antigravity plugin to ~/.gemini/config/plugins/
 *   node bin/brisktab-setup.mjs --doctor           # Run health & connectivity diagnostics
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { ensureBridgeConfig, getBridgeConfigPath, NATIVE_HOST_NAME } from '../server/protocol.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const MCP_BIN = path.join(REPO_ROOT, 'bin', 'brisktab-mcp.mjs');
const NATIVE_BIN = path.join(REPO_ROOT, 'bin', 'brisktab-native-host.mjs');
const EXT_DIR = path.join(REPO_ROOT, 'extension');
const PLUGIN_SRC = path.join(REPO_ROOT, 'antigravity-plugin');

function parseArgs(argv) {
  const args = { doctor: false, installPlugin: false, extensionId: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--doctor') args.doctor = true;
    else if (a === '--install-plugin') args.installPlugin = true;
    else if (a === '--extension-id' && argv[i + 1]) {
      args.extensionId = argv[++i].trim();
    }
  }
  return args;
}

function getNativeMessagingDirs() {
  const home = os.homedir();
  if (process.platform === 'darwin') {
    return [
      path.join(home, 'Library', 'Application Support', 'Google', 'Chrome', 'NativeMessagingHosts'),
      path.join(home, 'Library', 'Application Support', 'Google', 'Chrome Canary', 'NativeMessagingHosts'),
      path.join(home, 'Library', 'Application Support', 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts'),
      path.join(home, 'Library', 'Application Support', 'Chromium', 'NativeMessagingHosts'),
      path.join(home, 'Library', 'Application Support', 'Arc', 'User Data', 'NativeMessagingHosts'),
      path.join(home, 'Library', 'Application Support', 'Microsoft Edge', 'NativeMessagingHosts'),
      path.join(home, 'Library', 'Application Support', 'Vivaldi', 'NativeMessagingHosts'),
    ];
  }
  if (process.platform === 'linux') {
    return [
      path.join(home, '.config', 'google-chrome', 'NativeMessagingHosts'),
      path.join(home, '.config', 'chromium', 'NativeMessagingHosts'),
      path.join(home, '.config', 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts'),
      path.join(home, '.config', 'microsoft-edge', 'NativeMessagingHosts'),
      path.join(home, '.config', 'vivaldi', 'NativeMessagingHosts'),
    ];
  }
  return [];
}

function registerNativeMessaging(extensionId) {
  if (!/^[a-p]{32}$/.test(extensionId)) {
    throw new Error(`Invalid Chrome extension ID "${extensionId}". Expected 32 lowercase letters (a-p).`);
  }

  fs.chmodSync(NATIVE_BIN, 0o755);
  const manifest = {
    name: NATIVE_HOST_NAME,
    description: 'Brisktab Native Messaging Host',
    path: NATIVE_BIN,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${extensionId}/`],
  };

  const dirs = getNativeMessagingDirs();
  const written = [];
  for (const dir of dirs) {
    const parent = path.dirname(dir);
    if (fs.existsSync(parent)) {
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${NATIVE_HOST_NAME}.json`);
      fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
      written.push(file);
    }
  }
  return written;
}

function copyDirRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(s, d);
    } else {
      fs.copyFileSync(s, d);
    }
  }
}

function installAntigravityPlugin() {
  const dest = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'brisktab');
  copyDirRecursive(PLUGIN_SRC, dest);

  // Wire exact absolute paths for the local machine
  const mcpConfig = {
    mcpServers: {
      'brisktab': {
        command: process.execPath,
        args: [MCP_BIN],
      },
    },
  };
  fs.writeFileSync(path.join(dest, 'mcp_config.json'), JSON.stringify(mcpConfig, null, 2) + '\n', 'utf8');
  return dest;
}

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

async function runDoctor(cfg) {
  console.log('\nBrisktab — Doctor\n' + '='.repeat(40));
  console.log(`Node.js:          ${process.version}`);
  console.log(`Bridge Config:    ${getBridgeConfigPath()}`);
  console.log(`WS Endpoint:      ws://${cfg.wsHost}:${cfg.wsPort}`);
  console.log(`IPC Socket:       ${cfg.ipcPath}`);
  console.log(`Extension Dir:    ${EXT_DIR}`);

  const health = await checkDaemonHealth(cfg.wsPort);
  if (health.running) {
    console.log(
      `Bridge Daemon:    RUNNING (extensions=${health.data?.connectedExtensionCount ?? '?'}, sessions=${health.data?.activeSessions ?? '?'})`
    );
  } else {
    console.log('Bridge Daemon:    STOPPED (auto-starts when your agent invokes MCP, or run `npm run daemon`)');
  }

  const pluginPath = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'brisktab', 'plugin.json');
  console.log(`AGY Plugin:       ${fs.existsSync(pluginPath) ? 'INSTALLED (' + path.dirname(pluginPath) + ')' : 'NOT INSTALLED (run with --install-plugin)'}`);

  const nativeFiles = getNativeMessagingDirs()
    .map((d) => path.join(d, `${NATIVE_HOST_NAME}.json`))
    .filter((f) => fs.existsSync(f));
  console.log(
    `Native Host:      ${nativeFiles.length > 0 ? 'REGISTERED (' + nativeFiles.length + ' browser profile(s))' : 'NOT REGISTERED (optional; WebSocket mode works without Chrome restart)'}`
  );
  console.log('');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cfg = ensureBridgeConfig();

  if (args.doctor) {
    await runDoctor(cfg);
    return;
  }

  if (args.extensionId) {
    const written = registerNativeMessaging(args.extensionId);
    console.log(`Registered Chrome Native Messaging host (${NATIVE_HOST_NAME}) in:`);
    for (const f of written) console.log(`  - ${f}`);
    if (written.length === 0) {
      console.log('  (No supported Chromium browser profile directory found automatically.)');
    }
  }

  if (args.installPlugin) {
    const dest = installAntigravityPlugin();
    console.log(`Installed Antigravity plugin to: ${dest}`);
  }

  console.log('\nBrisktab Ready!\n' + '='.repeat(40));
  console.log(`1. Load Unpacked Extension in Chrome:`);
  console.log(`   chrome://extensions -> Enable Developer Mode -> Load unpacked ->`);
  console.log(`   ${EXT_DIR}\n`);
  console.log(`2. Click the Brisktab toolbar icon, paste this token under "Connect Brisktab", and click Connect:`);
  console.log(`   Port:  ${cfg.wsPort}`);
  console.log(`   Token: ${cfg.token}\n`);
  console.log(`3. Optional Native Messaging (auto-connects without token):`);
  console.log(`   node bin/brisktab-setup.mjs --extension-id <YOUR_32_CHAR_EXT_ID>\n`);
  console.log(`4. Connect to Google Antigravity:`);
  console.log(`   Option A (Plugin): node bin/brisktab-setup.mjs --install-plugin`);
  console.log(`   Option B (Global mcp_config.json):`);
  console.log(
    JSON.stringify(
      {
        mcpServers: {
          'brisktab': {
            command: process.execPath,
            args: [MCP_BIN],
          },
        },
      },
      null,
      2
    )
  );
  console.log('');
}

main().catch((err) => {
  console.error(`Setup error: ${err.message}`);
  process.exit(1);
});

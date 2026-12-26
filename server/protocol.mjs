import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

export const NATIVE_HOST_NAME = 'com.brisktab.bridge';
export const DEFAULT_WS_PORT = 19229;
export const PROTOCOL_VERSION = '1.0.0';
export const STORE_EXTENSION_ID = 'pjcegiponnjfmkbfiapcjhjahecbpdpm';
export const STORE_URL = `https://chromewebstore.google.com/detail/brisktab/${STORE_EXTENSION_ID}`;

export function getConfigDir() {
  const custom = process.env.BRISKTAB_HOME;
  if (custom) return path.resolve(custom);
  return path.join(os.homedir(), '.brisktab');
}

export function getBridgeConfigPath() {
  return path.join(getConfigDir(), 'bridge.json');
}

/** Where the bridge for configDir (default: this user's) listens. */
export function getIpcPath(configDir = getConfigDir()) {
  if (process.env.BRISKTAB_IPC) {
    return process.env.BRISKTAB_IPC;
  }
  if (process.platform === 'win32') {
    const hash = crypto
      .createHash('sha1')
      .update(configDir)
      .digest('hex')
      .slice(0, 12);
    return `\\\\.\\pipe\\brisktab-${hash}`;
  }
  return path.join(configDir, 'bridge.sock');
}

export function ensureBridgeConfig() {
  const dir = getConfigDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const cfgPath = getBridgeConfigPath();

  let config = null;
  if (fs.existsSync(cfgPath)) {
    try {
      config = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    } catch {
      config = null;
    }
  }

  // A damaged or hand-edited file can hold anything: a port that isn't one makes the bridge listen
  // on a file named after it, and a short or non-string token is no protection. Replace those.
  const wsPort = asPort(process.env.BRISKTAB_PORT) || asPort(config?.wsPort) || DEFAULT_WS_PORT;
  const savedToken = typeof config?.token === 'string' && config.token.length >= 32 ? config.token : null;
  const token = process.env.BRISKTAB_TOKEN || savedToken || crypto.randomBytes(24).toString('hex');

  const updated = {
    version: PROTOCOL_VERSION,
    wsHost: '127.0.0.1',
    wsPort,
    token,
    ipcPath: getIpcPath(),
    nativeHostName: NATIVE_HOST_NAME,
    updatedAt: new Date().toISOString(),
  };

  if (
    !config ||
    config.token !== updated.token ||
    config.wsPort !== updated.wsPort ||
    config.ipcPath !== updated.ipcPath
  ) {
    fs.writeFileSync(cfgPath, JSON.stringify(updated, null, 2) + '\n', { mode: 0o600 });
  }

  return updated;
}

/** A TCP port number (1-65535) from a number or a numeric string, else null. */
function asPort(value) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : null;
}

export function createId(prefix = 'req') {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

export function getBridgeLogPath() {
  return path.join(getConfigDir(), 'bridge.log');
}

/**
 * Start the bridge daemon in the background. Its stderr goes to bridge.log, so a bridge that
 * won't start (port taken, files missing) leaves the reason behind for lastBridgeError().
 */
export function spawnBridgeDaemon(script) {
  let log = 'ignore';
  try {
    const logPath = getBridgeLogPath();
    fs.mkdirSync(getConfigDir(), { recursive: true, mode: 0o700 });
    // Start the log over once it passes 256 KB, so it can't grow without bound.
    const tooBig = fs.existsSync(logPath) && fs.statSync(logPath).size > 256 * 1024;
    log = fs.openSync(logPath, tooBig ? 'w' : 'a', 0o600);
  } catch {
    log = 'ignore';
  }
  try {
    const child = spawn(process.execPath, [script], { detached: true, stdio: ['ignore', 'ignore', log], env: process.env });
    child.unref();
  } finally {
    if (typeof log === 'number') fs.closeSync(log);
  }
}

/** Why the bridge last failed to start, from bridge.log, or '' if it didn't. */
export function lastBridgeError({ sinceMs = 0 } = {}) {
  try {
    const logPath = getBridgeLogPath();
    if (fs.statSync(logPath).mtimeMs < sinceMs) return '';
    const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n');
    const last = lines.at(-1) || '';
    const m = /\[brisktab-bridge\] failed to start: (.*)$/.exec(last);
    return m ? m[1] : '';
  } catch {
    return '';
  }
}

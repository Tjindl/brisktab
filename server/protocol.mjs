import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const NATIVE_HOST_NAME = 'com.brisktab.bridge';
export const DEFAULT_WS_PORT = 19229;
export const PROTOCOL_VERSION = '1.0.0';

export function getConfigDir() {
  const custom = process.env.BRISKTAB_HOME;
  if (custom) return path.resolve(custom);
  return path.join(os.homedir(), '.brisktab');
}

export function getBridgeConfigPath() {
  return path.join(getConfigDir(), 'bridge.json');
}

export function getIpcPath() {
  if (process.env.BRISKTAB_IPC) {
    return process.env.BRISKTAB_IPC;
  }
  if (process.platform === 'win32') {
    const hash = crypto
      .createHash('sha1')
      .update(getConfigDir())
      .digest('hex')
      .slice(0, 12);
    return `\\\\.\\pipe\\brisktab-${hash}`;
  }
  return path.join(getConfigDir(), 'bridge.sock');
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

  const wsPort = Number(process.env.BRISKTAB_PORT) || config?.wsPort || DEFAULT_WS_PORT;
  const token =
    process.env.BRISKTAB_TOKEN ||
    config?.token ||
    crypto.randomBytes(24).toString('hex');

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

export function createId(prefix = 'req') {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

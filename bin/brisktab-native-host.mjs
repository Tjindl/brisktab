#!/usr/bin/env node
/**
 * Chrome Native Messaging Host binary.
 * Chrome launches this executable when the extension calls
 * `chrome.runtime.connectNative("com.brisktab.bridge")`.
 *
 * It bridges Chrome's 4-byte length-prefixed stdio pipe to the shared local
 * BridgeDaemon over IPC, auto-spawning the daemon if needed.
 */
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { NativeMessageDecoder, encodeNativeMessage } from '../server/native-framing.mjs';
import { ensureBridgeConfig } from '../server/protocol.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DAEMON_SCRIPT = path.join(__dirname, '..', 'server', 'bridge-daemon.mjs');

const cfg = ensureBridgeConfig();
let ipcSocket = null;
let ipcBuffer = '';
const outboundQueue = [];

function writeToChrome(obj) {
  try {
    process.stdout.write(encodeNativeMessage(obj));
  } catch (err) {
    process.stderr.write(`[brisktab-native-host] encode error: ${err.message}\n`);
  }
}

function sendToDaemon(obj) {
  const line = JSON.stringify(obj) + '\n';
  if (ipcSocket && !ipcSocket.destroyed) {
    ipcSocket.write(line);
  } else {
    outboundQueue.push(line);
  }
}

function connectDaemon(allowSpawn = true) {
  const sock = net.createConnection(cfg.ipcPath);

  sock.once('connect', () => {
    sock.setNoDelay(true);
    ipcSocket = sock;
    ipcBuffer = '';

    sock.write(
      JSON.stringify({
        type: 'register',
        role: 'native-extension',
        meta: { pid: process.pid, platform: process.platform },
      }) + '\n'
    );

    while (outboundQueue.length > 0) {
      sock.write(outboundQueue.shift());
    }

    writeToChrome({ type: 'native_connected', ts: Date.now() });
  });

  sock.on('data', (chunk) => {
    ipcBuffer += chunk.toString('utf8');
    let idx;
    while ((idx = ipcBuffer.indexOf('\n')) !== -1) {
      const line = ipcBuffer.slice(0, idx).trim();
      ipcBuffer = ipcBuffer.slice(idx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.type === 'to_extension' && msg.payload) {
          writeToChrome(msg.payload);
        }
      } catch {
        // ignore malformed line
      }
    }
  });

  sock.on('error', () => {
    ipcSocket = null;
    if (allowSpawn) {
      const child = spawn(process.execPath, [DAEMON_SCRIPT], {
        detached: true,
        stdio: 'ignore',
        env: process.env,
      });
      child.unref();
      setTimeout(() => connectDaemon(false), 300);
    } else {
      setTimeout(() => connectDaemon(true), 2000);
    }
  });

  sock.on('close', () => {
    ipcSocket = null;
    setTimeout(() => connectDaemon(true), 1000);
  });
}

const decoder = new NativeMessageDecoder(
  (msg) => {
    if (msg && msg.type === 'ping') {
      writeToChrome({ type: 'pong', ts: Date.now() });
      return;
    }
    sendToDaemon({ type: 'from_extension', payload: msg });
  },
  (err) => {
    process.stderr.write(`[brisktab-native-host] decode error: ${err.message}\n`);
  }
);

process.stdin.on('data', (chunk) => decoder.push(chunk));
process.stdin.on('end', () => {
  ipcSocket?.end();
  process.exit(0);
});

connectDaemon(true);

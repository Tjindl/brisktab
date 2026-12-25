#!/usr/bin/env node
/**
 * Chrome Native Messaging Host binary.
 * Chrome launches this executable when the extension calls
 * `chrome.runtime.connectNative("com.brisktab.bridge")`.
 *
 * It bridges Chrome's 4-byte length-prefixed stdio pipe to the shared local
 * BridgeDaemon over IPC, auto-spawning the daemon if needed.
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NativeMessageDecoder, encodeNativeMessage } from '../server/native-framing.mjs';
import { ensureBridgeConfig, spawnBridgeDaemon, lastBridgeError } from '../server/protocol.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DAEMON_SCRIPT = path.join(__dirname, '..', 'server', 'bridge-daemon.mjs');

const cfg = ensureBridgeConfig();
let ipcSocket = null;
let ipcBuffer = '';
const outboundQueue = [];
const MAX_QUEUED = 200; // while the bridge is down; older messages are stale by then anyway

// One reconnect at a time: 'error' and 'close' both fire for one failed attempt, and letting each
// schedule its own retry doubled the attempts every round (hundreds of bridge starts in seconds).
let reconnectTimer = null;
let failures = 0;
let nextSpawnAt = 0;
let spawnGapMs = 2000;
let reportedError = '';
let firstSpawnAt = 0;

function writeToChrome(obj) {
  try {
    process.stdout.write(encodeNativeMessage(obj));
  } catch (err) {
    process.stderr.write(`[brisktab-native-host] encode error: ${err.message}\n`);
    // Chrome can't take it (over 1 MB). A dropped request would leave its caller waiting for the
    // timeout, so answer it with the reason instead.
    if (obj?.type === 'tool_request' && obj.id) {
      sendToDaemon({
        type: 'from_extension',
        payload: { type: 'tool_response', id: obj.id, ok: false, error: `${obj.tool} couldn't be passed to Chrome: ${err.message}` },
      });
    }
  }
}

/** Tell the extension why there's no bridge, once per distinct reason. */
function reportError(code, message) {
  if (reportedError === message) return;
  reportedError = message;
  writeToChrome({ type: 'host_error', code, message });
}

function sendToDaemon(obj) {
  const line = JSON.stringify(obj) + '\n';
  if (ipcSocket && !ipcSocket.destroyed) {
    ipcSocket.write(line);
  } else {
    if (outboundQueue.length >= MAX_QUEUED) outboundQueue.shift();
    outboundQueue.push(line);
  }
}

function startBridge() {
  if (!fs.existsSync(DAEMON_SCRIPT)) {
    // Brisktab's files are gone (uninstalled, or the folder moved): retrying can't help.
    reportError('bridge_missing', "Brisktab's bridge was removed from this computer. Run npx brisktab setup in a terminal.");
    setTimeout(() => process.exit(1), 200); // let the message reach Chrome first
    return;
  }
  if (Date.now() < nextSpawnAt) return;
  // Back off between starts, so a bridge that can't start isn't started over and over.
  nextSpawnAt = Date.now() + spawnGapMs;
  spawnGapMs = Math.min(spawnGapMs * 2, 60000);
  firstSpawnAt ||= Date.now();
  spawnBridgeDaemon(DAEMON_SCRIPT);
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = failures <= 1 ? 300 : Math.min(500 * failures, 5000);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectDaemon();
  }, delay);
}

function connectDaemon() {
  const sock = net.createConnection(cfg.ipcPath);
  let connected = false;

  sock.once('connect', () => {
    connected = true;
    sock.setNoDelay(true);
    ipcSocket = sock;
    ipcBuffer = '';
    failures = 0;
    spawnGapMs = 2000;
    nextSpawnAt = 0;
    firstSpawnAt = 0;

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

    if (reportedError) {
      reportedError = '';
      writeToChrome({ type: 'host_error', code: 'none', message: '' });
    }
    writeToChrome({ type: 'native_connected', ts: Date.now() });
  });

  // A chunk can end inside a multibyte character: let Node's decoder hold it for the next one.
  sock.setEncoding('utf8');
  sock.on('data', (chunk) => {
    ipcBuffer += chunk;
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

  // 'close' always follows 'error' and decides what happens next.
  sock.on('error', () => {});

  sock.on('close', () => {
    if (ipcSocket === sock) ipcSocket = null;
    if (connected) {
      // The bridge stopped (restarted by setup, or crashed): reconnect, starting it if needed.
      writeToChrome({ type: 'native_bridge_lost', ts: Date.now() });
    }
    failures++;
    startBridge();
    // A bridge that failed to start logged why: pass that on as soon as it's there.
    const why = failures >= 3 && firstSpawnAt ? lastBridgeError({ sinceMs: firstSpawnAt - 1000 }) : '';
    if (why) reportError('bridge_failed', `Brisktab's bridge won't start: ${why}`);
    else if (failures >= 8) reportError('bridge_failed', "Brisktab's bridge won't start. Run npx brisktab doctor in a terminal.");
    scheduleReconnect();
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

connectDaemon();

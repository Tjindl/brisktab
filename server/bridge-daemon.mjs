import fs from 'node:fs';
import net from 'node:net';
import crypto from 'node:crypto';
import { URL, fileURLToPath } from 'node:url';
import { LocalWebSocketServer } from './ws-server.mjs';
import { ensureBridgeConfig, createId, PROTOCOL_VERSION, STORE_URL } from './protocol.mjs';

// Reported in /health so setup can tell a bridge left running from an older release.
const PACKAGE_VERSION = JSON.parse(
  fs.readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')
).version;

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// Chrome refuses a message from a native host over 1 MB. Bigger requests (uploads) go in parts
// of at most CHUNK_CHARS characters, which stay under the limit even when every one needs escaping.
const NATIVE_SAFE_BYTES = 900 * 1024;
const CHUNK_CHARS = 128 * 1024;

const cleanName = (name) => (typeof name === 'string' && name !== 'Agent' ? name.trim().slice(0, 60) : '');

/**
 * Local Bridge Daemon:
 * - Hosts a local Unix socket / Named Pipe IPC server for MCP servers and Native Messaging Hosts.
 * - Hosts a token-authenticated loopback WebSocket server for instant zero-restart Chrome Extension connections.
 * - Multiplexes multiple agent MCP sessions onto the connected Chrome Extension(s) with request queueing
 *   during transient MV3 service-worker reconnects.
 */
export class BridgeDaemon {
  constructor(options = {}) {
    const needsDiskConfig = !options.ipcPath || !options.token;
    const cfg = options.config || (needsDiskConfig ? ensureBridgeConfig() : {});
    this.config = cfg;
    this.ipcPath = options.ipcPath || cfg.ipcPath;
    this.wsHost = options.wsHost || cfg.wsHost || '127.0.0.1';
    this.wsPort = options.wsPort !== undefined ? options.wsPort : cfg.wsPort;
    this.token = options.token || cfg.token;
    this.requestTimeoutMs = options.requestTimeoutMs || 45000;
    this.queueWaitMs = options.queueWaitMs || 6000;

    this.ipcServer = null;
    this.wsServer = null;
    this.startedAt = Date.now();

    // Every IPC connection (agents and Chrome's native host), so stop() can end them all.
    this.ipcSockets = new Set();

    // Connected Chrome extensions (either 'websocket' or 'native')
    // id -> { id, transport, send(msg), connectedAt, lastPongAt, meta }
    this.extensions = new Map();

    // Connected MCP client sessions
    // sessionId -> { sessionId, socket, name, connectedAt }
    this.sessions = new Map();

    // In-flight tool calls waiting for extension response
    // requestId -> { resolve, reject, timer, sessionId, tool, startedAt }
    this.pending = new Map();

    // Requests queued briefly while waiting for MV3 extension reconnect
    this.queued = [];

    // sessionId -> browser instanceId chosen with select_browser
    this.browserSelection = new Map();

    // When the last extension left, so "not connected" can say how long ago.
    this.extensionLostAt = 0;

    this.heartbeatTimer = null;
    this.stats = {
      totalCalls: 0,
      failedCalls: 0,
      totalLatencyMs: 0,
    };
  }

  async start() {
    const already = () => Object.assign(new Error(`Bridge daemon already running on ${this.ipcPath}`), { code: 'BT_ALREADY_RUNNING' });
    if (process.platform !== 'win32' && fs.existsSync(this.ipcPath) && (await this._isIpcAlive())) throw already();

    // Claim the TCP port first: only one process can hold it, so it works as the start lock.
    // Removing a stale socket file before holding it let two starters race: the loser could
    // delete the winner's fresh socket, then exit, leaving a running bridge nobody could reach.
    try {
      await this._startWsServer();
    } catch (err) {
      if (err.code === 'EADDRINUSE' && err.port) {
        const other = await this._whoHasPort(err.port);
        if (other?.ipcPath === this.ipcPath) throw already();
        if (other) err.holder = `another Brisktab bridge (${other.ipcPath})`;
      }
      throw err;
    }

    if (process.platform !== 'win32' && fs.existsSync(this.ipcPath)) {
      try {
        fs.unlinkSync(this.ipcPath); // stale: nothing answered on it above
      } catch {
        // ignore
      }
    }
    try {
      await this._startIpcServer();
    } catch (err) {
      await this.wsServer?.close().catch(() => {});
      this.wsServer = null;
      throw err;
    }

    // Periodic heartbeat to keep WS links fresh and evict dead links
    this.heartbeatTimer = setInterval(() => {
      const now = Date.now();
      for (const [id, ext] of this.extensions.entries()) {
        if (ext.transport === 'websocket') {
          if (now - ext.lastPongAt > 65000) {
            ext.close?.();
            this._onExtensionGone(id);
            continue;
          }
          ext.ping?.('hb');
        }
      }
    }, 20000);
    this.heartbeatTimer.unref?.();

    return {
      ipcPath: this.ipcPath,
      wsPort: this.wsServer.port,
      wsHost: this.wsHost,
    };
  }

  async stop() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    for (const req of this.pending.values()) {
      clearTimeout(req.timer);
      req.reject(new Error('Bridge daemon shutting down'));
    }
    this.pending.clear();

    for (const item of this.queued) {
      clearTimeout(item.timer);
      item.reject(new Error('Bridge daemon shutting down'));
    }
    this.queued = [];

    for (const session of this.sessions.values()) {
      session.socket.destroy();
    }
    this.sessions.clear();

    // A server finishes closing only once every connection has ended, and Chrome's native host
    // keeps its connection for as long as Chrome is open: without this, stop() never returns and
    // an update leaves this bridge holding Chrome while agents reach the new one.
    for (const socket of this.ipcSockets) socket.destroy();
    this.ipcSockets.clear();

    if (this.wsServer) {
      await this.wsServer.close();
      this.wsServer = null;
    }

    if (this.ipcServer) {
      await new Promise((resolve) => this.ipcServer.close(() => resolve()));
      this.ipcServer = null;
    }

    if (process.platform !== 'win32' && fs.existsSync(this.ipcPath)) {
      try {
        fs.unlinkSync(this.ipcPath);
      } catch {
        // ignore
      }
    }
  }

  /** The status of the Brisktab bridge holding a port, or null if it isn't one. */
  async _whoHasPort(port) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) });
      const body = await res.json();
      return body?.ok && typeof body.ipcPath === 'string' ? body : null;
    } catch {
      return null;
    }
  }

  _isIpcAlive() {
    return new Promise((resolve) => {
      const sock = net.createConnection(this.ipcPath);
      sock.once('connect', () => {
        sock.end();
        resolve(true);
      });
      sock.once('error', () => resolve(false));
    });
  }

  _startIpcServer() {
    return new Promise((resolve, reject) => {
      this.ipcServer = net.createServer((socket) => this._handleIpcSocket(socket));
      this.ipcServer.once('error', reject);
      this.ipcServer.listen(this.ipcPath, () => {
        if (process.platform !== 'win32') {
          try {
            fs.chmodSync(this.ipcPath, 0o600);
          } catch {
            // ignore
          }
        }
        resolve();
      });
    });
  }

  _startWsServer() {
    this.wsServer = new LocalWebSocketServer({
      host: this.wsHost,
      port: this.wsPort,
      verifyClient: (req) => {
        const parsed = new URL(req.url || '/', `http://${this.wsHost}`);
        const candidate = parsed.searchParams.get('token') || req.headers['x-brisktab-token'];
        if (!timingSafeEqualStr(candidate || '', this.token)) {
          return { ok: false, status: 401, message: 'Unauthorized' };
        }
        return { ok: true };
      },
      onHttpRequest: (req, res) => {
        if (req.url === '/health') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(this.getStatus()));
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found' }));
      },
    });

    this.wsServer.on('connection', (ws) => {
      const extId = createId('ext_ws');
      const entry = {
        id: extId,
        transport: 'websocket',
        connectedAt: Date.now(),
        lastPongAt: Date.now(),
        meta: {},
        send: (msg) => ws.sendJson(msg),
        ping: (payload) => ws.ping(payload),
        close: () => ws.close(1000, 'closing'),
      };
      this.extensions.set(extId, entry);

      ws.on('pong', () => {
        entry.lastPongAt = Date.now();
      });

      // Socket errors (e.g. ECONNRESET when Chrome quits) are followed by 'close', which
      // does the cleanup. Without a listener, EventEmitter would throw and kill the daemon.
      ws.on('error', () => {});

      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw);
          this._handleExtensionMessage(extId, msg);
        } catch {
          // ignore malformed JSON
        }
      });

      ws.on('close', () => this._onExtensionGone(extId));

      ws.sendJson({
        type: 'bridge_hello',
        version: PROTOCOL_VERSION,
        extensionId: extId,
        sessions: this.sessions.size,
      });

      this._flushQueue();
      this._broadcastSessionCount();
    });

    return this.wsServer.listen();
  }

  _handleIpcSocket(socket) {
    this.ipcSockets.add(socket);
    socket.once('close', () => this.ipcSockets.delete(socket));
    socket.setNoDelay(true);
    let buf = '';
    let role = null;
    let entityId = null;

    const sendLine = (obj) => {
      if (!socket.destroyed) {
        socket.write(JSON.stringify(obj) + '\n');
      }
    };

    // A chunk can end inside a multibyte character: let Node's decoder hold it for the next one.
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;

        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }

        if (msg.type === 'register') {
          role = msg.role;
          if (role === 'mcp-client') {
            entityId = msg.sessionId || createId('sess');
            this.sessions.set(entityId, {
              sessionId: entityId,
              socket,
              // 1.6.0 and older servers all say 'Agent'; '' means "not known".
              name: cleanName(msg.name),
              connectedAt: Date.now(),
            });
            sendLine({
              type: 'registered',
              sessionId: entityId,
              status: this.getStatus(),
            });
            this._broadcastSessionCount();
          } else if (role === 'native-extension') {
            entityId = createId('ext_native');
            this.extensions.set(entityId, {
              id: entityId,
              transport: 'native',
              connectedAt: Date.now(),
              lastPongAt: Date.now(),
              meta: msg.meta || {},
              send: (payload) => sendLine({ type: 'to_extension', payload }),
              close: () => socket.end(),
            });
            sendLine({ type: 'registered', extensionId: entityId });
            this._flushQueue();
            this._broadcastSessionCount();
          }
          continue;
        }

        if (role === 'native-extension' && msg.type === 'from_extension') {
          this._handleExtensionMessage(entityId, msg.payload);
          continue;
        }

        if (role === 'mcp-client') {
          if (msg.type === 'status') {
            sendLine({ type: 'status_result', id: msg.id, result: this.getStatus() });
          } else if (msg.type === 'session_info') {
            const session = this.sessions.get(entityId);
            if (session) {
              session.name = cleanName(msg.name);
              this._broadcastSessionCount();
            }
          } else if (msg.type === 'tool_call') {
            this.invokeExtensionTool({
              sessionId: entityId,
              tool: msg.tool,
              args: msg.args || {},
              timeoutMs: msg.timeoutMs,
            })
              .then((result) => sendLine({ type: 'tool_result', id: msg.id, ok: true, result }))
              .catch((err) =>
                sendLine({
                  type: 'tool_result',
                  id: msg.id,
                  ok: false,
                  error: err.message || String(err),
                })
              );
          }
        }
      }
    });

    const cleanup = () => {
      if (role === 'mcp-client' && entityId) {
        this.sessions.delete(entityId);
        this.browserSelection.delete(entityId);
        // Notify extension so it can clean up/unpin session metadata if needed
        for (const ext of this.extensions.values()) {
          ext.send({ type: 'session_closed', sessionId: entityId });
        }
        this._broadcastSessionCount();
      } else if (role === 'native-extension' && entityId) {
        this._onExtensionGone(entityId);
      }
    };

    socket.on('close', cleanup);
    socket.on('error', cleanup);
  }

  /**
   * An extension connection ended. Calls it was running can't be answered any more: fail them now
   * with the reason instead of leaving the agent to wait for the timeout.
   */
  _onExtensionGone(extId) {
    if (!this.extensions.delete(extId)) return;
    if (this.extensions.size === 0) this.extensionLostAt = Date.now();
    for (const [id, req] of this.pending) {
      if (req.extId !== extId) continue;
      clearTimeout(req.timer);
      this.pending.delete(id);
      this.stats.failedCalls++;
      req.reject(
        new Error(
          `Chrome disconnected while running ${req.tool} (Chrome was closed, or the Brisktab extension restarted or was turned off). ` +
            'The action may or may not have happened: check the page with read_page or screenshot before trying it again.'
        )
      );
    }
    this._broadcastSessionCount();
  }

  _handleExtensionMessage(extId, msg) {
    const ext = this.extensions.get(extId);
    if (!ext || !msg) return;

    if (msg.type === 'hello') {
      ext.meta = msg.meta || {};
      ext.lastPongAt = Date.now();
      this._flushQueue();
      return;
    }

    if (msg.type === 'ping') {
      ext.lastPongAt = Date.now();
      ext.send({ type: 'pong', ts: Date.now() });
      return;
    }

    if (msg.type === 'pong') {
      ext.lastPongAt = Date.now();
      return;
    }

    if (msg.type === 'tool_response' && msg.id) {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(msg.id);

      const durationMs = Date.now() - pending.startedAt;
      this.stats.totalLatencyMs += durationMs;

      if (msg.ok) {
        pending.resolve({ ...msg.result, _bridgeLatencyMs: durationMs });
      } else {
        this.stats.failedCalls++;
        pending.reject(new Error(this._explainExtensionError(ext, pending.tool, msg.error)));
      }
    }
  }

  /**
   * The bridge (from npm) can be newer than the extension (the Chrome Web Store reviews each
   * version first): a tool the extension doesn't have yet is that, not an "Unknown tool".
   */
  _explainExtensionError(ext, tool, error) {
    const raw = error || 'Extension tool execution failed';
    if (!/^Unknown tool: /.test(raw)) return raw;
    return (
      `${tool} needs a newer Brisktab extension: this Chrome has ${ext.meta?.version || 'an older version'}, and this tool came after it. ` +
      'Ask the user to update the extension (chrome://extensions, turn on Developer mode, click Update); a new version can take a few ' +
      'days to reach the Chrome Web Store. Until then, do this another way.'
    );
  }

  /** Stable browser identity: one per extension install (survives MV3 worker reconnects). */
  _browserIdOf(ext) {
    return ext.meta?.instanceId || ext.id;
  }

  _pickExtension(sessionId) {
    if (this.extensions.size === 0) return null;
    const wanted = sessionId ? this.browserSelection.get(sessionId) : null;
    let best = null;
    for (const ext of this.extensions.values()) {
      // A selected browser that is momentarily disconnected yields null, so the call queues
      // for its reconnect instead of silently running in a different browser.
      if (wanted && this._browserIdOf(ext) !== wanted) continue;
      if (!best) {
        best = ext;
        continue;
      }
      // Prefer native messaging if both connected, otherwise most recently active WebSocket
      if (ext.transport === 'native' && best.transport !== 'native') {
        best = ext;
      } else if (ext.transport === best.transport && ext.lastPongAt > best.lastPongAt) {
        best = ext;
      }
    }
    return best;
  }

  listBrowsers(sessionId) {
    const selected = this.browserSelection.get(sessionId) || null;
    const active = this._pickExtension(sessionId);
    const byId = new Map();
    for (const ext of this.extensions.values()) {
      const id = this._browserIdOf(ext);
      const entry = byId.get(id) || {
        browser_id: id,
        name: ext.meta?.browserName || 'Chrome',
        version: ext.meta?.browserVersion || '',
        extensionVersion: ext.meta?.version || '',
        platform: ext.meta?.platform || '',
        transports: [],
        connectedAt: ext.connectedAt,
      };
      entry.transports.push(ext.transport);
      byId.set(id, entry);
    }
    const browsers = [...byId.values()].map((b) => ({
      ...b,
      selected: selected ? b.browser_id === selected : !!active && this._browserIdOf(active) === b.browser_id,
    }));
    return {
      count: browsers.length,
      selectionMode: selected ? 'pinned' : 'automatic',
      browsers,
    };
  }

  selectBrowser(sessionId, browserId) {
    if (!browserId) {
      this.browserSelection.delete(sessionId);
      return { ...this.listBrowsers(sessionId), message: 'Selection cleared: using the most recently active browser.' };
    }
    const known = [...this.extensions.values()].some((e) => this._browserIdOf(e) === browserId);
    if (!known) {
      throw new Error(`No connected browser "${browserId}". Call list_browsers to see connected browsers.`);
    }
    this.browserSelection.set(sessionId, browserId);
    return this.listBrowsers(sessionId);
  }

  _sessionList() {
    return [...this.sessions.values()].map((s) => ({ name: s.name, connectedAt: s.connectedAt }));
  }

  _broadcastSessionCount() {
    const sessions = this._sessionList();
    for (const ext of this.extensions.values()) {
      ext.send({ type: 'sessions_update', count: sessions.length, sessions });
    }
  }

  _flushQueue() {
    if (this.queued.length === 0) return;
    const waiting = [];
    for (const item of this.queued.splice(0, this.queued.length)) {
      const ext = this._pickExtension(item.payload.sessionId);
      if (!ext) {
        waiting.push(item);
        continue;
      }
      clearTimeout(item.timer);
      this._dispatchToExtension(ext, item.payload, item.resolve, item.reject, item.timeoutMs);
    }
    this.queued.push(...waiting);
  }

  invokeExtensionTool({ sessionId, tool, args, timeoutMs }) {
    // Browser selection is the daemon's job: it is the only component that sees every browser.
    if (tool === 'list_browsers') return Promise.resolve(this.listBrowsers(sessionId));
    if (tool === 'select_browser') {
      try {
        return Promise.resolve(this.selectBrowser(sessionId, args?.browser_id));
      } catch (err) {
        return Promise.reject(err);
      }
    }
    this.stats.totalCalls++;
    const payload = {
      type: 'tool_request',
      id: createId('call'),
      sessionId,
      // Which app is asking, so the extension can apply the user's per-app switch.
      sessionName: this.sessions.get(sessionId)?.name || '',
      tool,
      args,
    };

    const ext = this._pickExtension(sessionId);
    if (ext) {
      return new Promise((resolve, reject) => {
        this._dispatchToExtension(ext, payload, resolve, reject, timeoutMs || this.requestTimeoutMs);
      });
    }

    // Queue in case the extension is on its way: just after the bridge started (Chrome's native
    // host retries for a few seconds), or just after it dropped (the extension reconnects within
    // its 24 s heartbeat). Otherwise Chrome is closed or the extension is missing, and waiting
    // the full time on every call only slows the agent down.
    const now = Date.now();
    const reconnecting = now - this.startedAt < 15000 || (this.extensionLostAt && now - this.extensionLostAt < 60000);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.queued.findIndex((q) => q.payload.id === payload.id);
        if (idx !== -1) this.queued.splice(idx, 1);
        this.stats.failedCalls++;
        reject(new Error(this._notConnectedMessage()));
      }, reconnecting ? this.queueWaitMs : Math.min(this.queueWaitMs, 1000));

      this.queued.push({
        payload,
        resolve,
        reject,
        timer,
        timeoutMs: timeoutMs || this.requestTimeoutMs,
      });
    });
  }

  /** Send a request, in parts when native messaging can't carry it whole. A string return is an error. */
  _sendToExtension(ext, payload) {
    if (ext.transport !== 'native') return ext.send(payload);
    const json = JSON.stringify(payload);
    if (Buffer.byteLength(json) <= NATIVE_SAFE_BYTES) return ext.send(payload);
    if (!ext.meta?.features?.includes('chunks')) {
      return (
        `${payload.tool} is too big to pass to this version of the Brisktab extension (${(json.length / 1048576).toFixed(1)} MB; ` +
        'it takes up to 1 MB). Ask the user to update the extension: chrome://extensions, Developer mode, Update.'
      );
    }
    const total = Math.ceil(json.length / CHUNK_CHARS);
    for (let index = 0; index < total; index++) {
      const data = json.slice(index * CHUNK_CHARS, (index + 1) * CHUNK_CHARS);
      if (ext.send({ type: 'chunk', id: payload.id, index, total, data }) === false) return false;
    }
    return true;
  }

  _notConnectedMessage() {
    if (this.extensionLostAt) {
      const ago = Math.max(1, Math.round((Date.now() - this.extensionLostAt) / 1000));
      // Chrome restarts a stopped extension worker by the next 30 s alarm (sooner on any tab
      // event), so a recent drop is usually over by itself.
      const next =
        ago < 35
          ? 'If Chrome is open, the extension usually reconnects by itself within 30 s: wait a few seconds and try again. If it still fails, ask the user to open Chrome. '
          : 'Ask the user to open Chrome, then try again. ';
      return (
        `Chrome disconnected from Brisktab ${ago} s ago: Chrome was closed, or the Brisktab extension was turned off or is restarting. ` +
        next +
        "If it doesn't reconnect, ask them to run npx brisktab doctor in a terminal."
      );
    }
    return (
      "Brisktab can't reach Chrome: the Brisktab extension isn't connected. Ask the user to open Chrome and check that the " +
      `Brisktab extension is installed and turned on (${STORE_URL}). It connects by itself within about 15 seconds. ` +
      'If it still doesn\'t, ask them to run npx brisktab doctor in a terminal.'
    );
  }

  _dispatchToExtension(ext, payload, resolve, reject, timeoutMs) {
    const startedAt = Date.now();
    const timer = setTimeout(() => {
      this.pending.delete(payload.id);
      this.stats.failedCalls++;
      reject(
        new Error(
          `Chrome didn't finish ${payload.tool} within ${Math.round(timeoutMs / 1000)} s. The page may be very slow, frozen, ` +
            'or blocked by a dialog such as an alert. Take a screenshot to see the tab before trying again, and ask the user to close any dialog.'
        )
      );
    }, timeoutMs);

    this.pending.set(payload.id, {
      resolve,
      reject,
      timer,
      extId: ext.id,
      sessionId: payload.sessionId,
      tool: payload.tool,
      startedAt,
    });

    const sent = this._sendToExtension(ext, payload);
    if (typeof sent === 'string') {
      clearTimeout(timer);
      this.pending.delete(payload.id);
      this.stats.failedCalls++;
      reject(new Error(sent));
      return;
    }
    if (sent === false) {
      clearTimeout(timer);
      this.pending.delete(payload.id);
      this.stats.failedCalls++;
      reject(new Error(`Couldn't send ${payload.tool} to Chrome: the connection to the extension just closed. Try again in a few seconds.`));
    }
  }

  getStatus() {
    const extensions = [];
    for (const ext of this.extensions.values()) {
      extensions.push({
        id: ext.id,
        transport: ext.transport,
        connectedAt: ext.connectedAt,
        lastPongAt: ext.lastPongAt,
        meta: ext.meta,
      });
    }
    return {
      ok: true,
      version: PROTOCOL_VERSION,
      appVersion: PACKAGE_VERSION,
      pid: process.pid,
      uptimeMs: Date.now() - this.startedAt,
      wsPort: this.wsServer?.port || this.wsPort,
      ipcPath: this.ipcPath,
      extensions,
      connectedExtensionCount: extensions.length,
      activeSessions: this.sessions.size,
      sessions: this._sessionList(),
      stats: {
        ...this.stats,
        avgLatencyMs:
          this.stats.totalCalls > 0
            ? Math.round(this.stats.totalLatencyMs / this.stats.totalCalls)
            : 0,
      },
    };
  }
}

// Run standalone if invoked directly. Compare the real file paths, not this module's URL with the
// path it was started from: the URL spells a space %20, Windows paths use backslashes, and either
// can go through a symlink. A mismatch meant the bridge exited at once, silently.
function startedDirectly() {
  if (!process.argv[1]) return false;
  try {
    const started = fs.realpathSync(process.argv[1]);
    const self = fs.realpathSync(fileURLToPath(import.meta.url));
    return process.platform === 'win32' ? started.toLowerCase() === self.toLowerCase() : started === self;
  } catch {
    return false;
  }
}

if (startedDirectly()) {
  const daemon = new BridgeDaemon();
  daemon
    .start()
    .then((info) => {
      process.stderr.write(
        `[brisktab-bridge] daemon listening on ws://${info.wsHost}:${info.wsPort} and ipc=${info.ipcPath}\n`
      );
    })
    .catch((err) => {
      // Two starters raced (an agent and Chrome) and the other one won, which is fine. A taken
      // socket path means the same; only a taken TCP port (err.port set) is a real conflict.
      if (err.code === 'BT_ALREADY_RUNNING' || (err.code === 'EADDRINUSE' && !err.port)) process.exit(0);
      // One line, read back by lastBridgeError() so agents and the extension can show it.
      const why =
        err.code === 'EADDRINUSE'
          ? `port ${daemon.wsPort} is already in use by ${err.holder || 'another program'}. Free it, or choose another port with BRISKTAB_PORT=<port> npx brisktab setup`
          : err.message;
      process.stderr.write(`[brisktab-bridge] failed to start: ${why}\n`);
      process.exit(1);
    });

  const shutdown = async () => {
    await daemon.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

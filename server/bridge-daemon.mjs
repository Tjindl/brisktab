import fs from 'node:fs';
import net from 'node:net';
import crypto from 'node:crypto';
import { URL, fileURLToPath } from 'node:url';
import { LocalWebSocketServer } from './ws-server.mjs';
import { ensureBridgeConfig, createId, PROTOCOL_VERSION } from './protocol.mjs';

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

    this.heartbeatTimer = null;
    this.stats = {
      totalCalls: 0,
      failedCalls: 0,
      totalLatencyMs: 0,
    };
  }

  async start() {
    // Clean up stale Unix socket file if needed
    if (process.platform !== 'win32' && fs.existsSync(this.ipcPath)) {
      const alive = await this._isIpcAlive();
      if (alive) {
        throw new Error(`Bridge daemon already running on ${this.ipcPath}`);
      }
      try {
        fs.unlinkSync(this.ipcPath);
      } catch {
        // ignore
      }
    }

    await this._startIpcServer();
    await this._startWsServer();

    // Periodic heartbeat to keep WS links fresh and evict dead links
    this.heartbeatTimer = setInterval(() => {
      const now = Date.now();
      for (const [id, ext] of this.extensions.entries()) {
        if (ext.transport === 'websocket') {
          if (now - ext.lastPongAt > 65000) {
            ext.close?.();
            this.extensions.delete(id);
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

      ws.on('close', () => {
        this.extensions.delete(extId);
        this._broadcastSessionCount();
      });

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
    socket.setNoDelay(true);
    let buf = '';
    let role = null;
    let entityId = null;

    const sendLine = (obj) => {
      if (!socket.destroyed) {
        socket.write(JSON.stringify(obj) + '\n');
      }
    };

    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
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
              name: msg.name || 'Agent',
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
        this.extensions.delete(entityId);
      }
    };

    socket.on('close', cleanup);
    socket.on('error', cleanup);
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
        pending.reject(new Error(msg.error || 'Extension tool execution failed'));
      }
    }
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

  _broadcastSessionCount() {
    for (const ext of this.extensions.values()) {
      ext.send({ type: 'sessions_update', count: this.sessions.size });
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
      tool,
      args,
    };

    const ext = this._pickExtension(sessionId);
    if (ext) {
      return new Promise((resolve, reject) => {
        this._dispatchToExtension(ext, payload, resolve, reject, timeoutMs || this.requestTimeoutMs);
      });
    }

    // Queue briefly in case the Chrome MV3 service worker is waking up/reconnecting
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.queued.findIndex((q) => q.payload.id === payload.id);
        if (idx !== -1) this.queued.splice(idx, 1);
        this.stats.failedCalls++;
        reject(
          new Error(
            'Chrome extension is not connected. Open Chrome, ensure "Brisktab" is loaded/enabled, and verify the bridge token in the extension popup or run `npm run doctor`.'
          )
        );
      }, this.queueWaitMs);

      this.queued.push({
        payload,
        resolve,
        reject,
        timer,
        timeoutMs: timeoutMs || this.requestTimeoutMs,
      });
    });
  }

  _dispatchToExtension(ext, payload, resolve, reject, timeoutMs) {
    const startedAt = Date.now();
    const timer = setTimeout(() => {
      this.pending.delete(payload.id);
      this.stats.failedCalls++;
      reject(new Error(`Tool "${payload.tool}" timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    this.pending.set(payload.id, {
      resolve,
      reject,
      timer,
      sessionId: payload.sessionId,
      tool: payload.tool,
      startedAt,
    });

    const sent = ext.send(payload);
    if (sent === false) {
      clearTimeout(timer);
      this.pending.delete(payload.id);
      this.stats.failedCalls++;
      reject(new Error('Failed to send message to Chrome extension transport'));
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

// Run standalone if invoked directly
if (import.meta.url === `file://${process.argv[1]}`) {
  const daemon = new BridgeDaemon();
  daemon
    .start()
    .then((info) => {
      process.stderr.write(
        `[brisktab-bridge] daemon listening on ws://${info.wsHost}:${info.wsPort} and ipc=${info.ipcPath}\n`
      );
    })
    .catch((err) => {
      process.stderr.write(`[brisktab-bridge] failed to start: ${err.message}\n`);
      process.exit(1);
    });

  const shutdown = async () => {
    await daemon.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

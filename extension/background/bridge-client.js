import { NATIVE_HOST_NAME, DEFAULT_WS_PORT } from '../shared/constants.js';

let identityPromise = null;
/**
 * Identity sent to the daemon so list_browsers/select_browser can tell browsers apart.
 * instanceId is generated once per install and persisted, so it survives worker restarts.
 */
function getIdentity() {
  identityPromise ||= (async () => {
    let { agInstanceId } = await chrome.storage.local.get('agInstanceId');
    if (!agInstanceId) {
      agInstanceId = crypto.randomUUID();
      await chrome.storage.local.set({ agInstanceId });
    }
    const uaData = navigator.userAgentData;
    const brands = uaData?.brands || [];
    const brand =
      brands.find((b) => !/not.?a.?brand|chromium/i.test(b.brand)) || brands.find((b) => /chromium/i.test(b.brand));
    return {
      instanceId: agInstanceId,
      browserName: brand?.brand || 'Chrome',
      browserVersion: brand?.version || '',
      platform: uaData?.platform || '',
      extensionId: chrome.runtime.id,
      // What this extension understands beyond the base protocol; 'chunks': big requests in parts.
      features: ['chunks'],
      version: chrome.runtime.getManifest().version,
      userAgent: navigator.userAgent,
    };
  })();
  return identityPromise;
}

/**
 * Dual-transport resilient bridge client for MV3 Service Worker:
 * - Connects instantly via authenticated loopback WebSocket (no Chrome restart required!).
 * - Also supports Chrome Native Messaging when registered.
 * - Uses chrome.alarms heartbeats and exponential backoff to survive MV3 worker idling.
 */
export class BridgeClient {
  constructor({ onToolRequest, onStateChange }) {
    this.onToolRequest = onToolRequest;
    this.onStateChange = onStateChange;

    this.ws = null;
    this.nativePort = null;
    this.settings = { wsPort: DEFAULT_WS_PORT, token: '', preferNative: true };

    this.state = {
      connected: false,
      transport: 'disconnected', // 'websocket' | 'native' | 'disconnected'
      sessions: 0,
      apps: [], // names of the AI apps connected now, where they reported one
      lastPingMs: null,
      lastError: '',
      // Why the native host can't reach the bridge (files removed, bridge won't start), from the host itself.
      hostError: '',
      connectedAt: null,
    };

    this._pingSentAt = 0;
    this._chunks = new Map(); // request id -> parts, for requests too big for one native message
    this._reconnectAttempts = 0;
    this._reconnectTimer = null;
  }

  configure(settings) {
    const changed =
      settings.wsPort !== this.settings.wsPort ||
      settings.token !== this.settings.token ||
      settings.preferNative !== this.settings.preferNative;
    this.settings = { ...this.settings, ...settings };
    if (changed) {
      this.reconnectNow();
    }
  }

  start() {
    chrome.alarms.create('bt-bridge-heartbeat', { periodInMinutes: 0.4 });
    this.connect();
  }

  onHeartbeatAlarm() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this._pingSentAt = Date.now();
      this.ws.send(JSON.stringify({ type: 'ping', ts: this._pingSentAt }));
      return;
    }
    if (this.nativePort) {
      try {
        this._pingSentAt = Date.now();
        this.nativePort.postMessage({ type: 'ping', ts: this._pingSentAt });
        return;
      } catch {
        this.nativePort = null;
      }
    }
    this.connect();
  }

  reconnectNow() {
    this._clearReconnectTimer();
    this._closeAll();
    this._reconnectAttempts = 0;
    this.connect();
  }

  connect() {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    if (this.nativePort) {
      return;
    }

    // If token is configured, instant WebSocket connects without requiring native host registration or Chrome restart.
    if (this.settings.token) {
      this._connectWebSocket();
      return;
    }

    if (this.settings.preferNative) {
      this._connectNative();
    } else {
      this._updateState({
        connected: false,
        transport: 'disconnected',
        lastError: 'Missing bridge token. Run npx brisktab setup, or paste the token from ~/.brisktab/bridge.json',
      });
    }
  }

  _connectWebSocket() {
    const port = this.settings.wsPort || DEFAULT_WS_PORT;
    const url = `ws://127.0.0.1:${port}/?token=${encodeURIComponent(this.settings.token)}`;

    let ws;
    try {
      ws = new WebSocket(url);
    } catch (err) {
      this._updateState({ connected: false, transport: 'disconnected', lastError: err.message });
      this._scheduleReconnect();
      return;
    }

    this.ws = ws;

    ws.onopen = () => {
      this._reconnectAttempts = 0;
      this._updateState({
        connected: true,
        transport: 'websocket',
        lastError: '',
        connectedAt: Date.now(),
      });
      getIdentity().then((meta) => this._send({ type: 'hello', meta }));
    };

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        this._handleIncoming(msg);
      } catch {
        // ignore malformed JSON
      }
    };

    ws.onerror = () => {
      // handled in onclose
    };

    ws.onclose = async (ev) => {
      if (this.ws === ws) this.ws = null;
      let reason = ev.reason || `Disconnected (code ${ev.code})`;
      if (ev.code === 1006) {
        // A rejected token and a stopped daemon both look like 1006 to the browser; the
        // daemon's unauthenticated /health endpoint tells them apart.
        const alive = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(800) })
          .then((r) => r.ok)
          .catch(() => false);
        reason = alive
          ? 'The bridge rejected this token. Copy it again from ~/.brisktab/bridge.json'
          : "The bridge isn't running. Start your agent (it starts the bridge) or run npx brisktab setup";
      }

      this._updateState({
        connected: false,
        transport: 'disconnected',
        lastError: reason,
        sessions: 0,
        apps: [],
      });

      // Fallback to native messaging if available
      if (this.settings.preferNative && this._reconnectAttempts === 0) {
        this._reconnectAttempts++;
        this._connectNative();
      } else {
        this._scheduleReconnect();
      }
    };
  }

  _connectNative() {
    try {
      const port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
      this.nativePort = port;

      port.onMessage.addListener((msg) => {
        if (msg?.type === 'host_error') {
          this._updateState(msg.message ? { hostError: msg.message, connected: false, transport: 'disconnected' } : { hostError: '' });
          return;
        }
        if (msg?.type === 'native_bridge_lost') {
          // The host is still here and reconnects by itself; until then nothing can run.
          this._updateState({ connected: false, transport: 'disconnected', lastError: 'Reconnecting to the Brisktab bridge', sessions: 0, apps: [] });
          return;
        }
        if (msg?.type === 'native_connected') {
          this._reconnectAttempts = 0;
          this._updateState({
            connected: true,
            transport: 'native',
            lastError: '',
            hostError: '',
            connectedAt: Date.now(),
          });
          getIdentity().then((meta) => {
            try {
              port.postMessage({ type: 'hello', meta });
            } catch {
              // port closed before identity resolved
            }
          });
          return;
        }
        this._handleIncoming(msg);
      });

      port.onDisconnect.addListener(() => {
        const err = chrome.runtime.lastError?.message || 'Native messaging host disconnected';
        if (this.nativePort === port) this.nativePort = null;
        this._updateState({
          connected: false,
          transport: 'disconnected',
          lastError: err,
          sessions: 0,
          apps: [],
        });
        this._scheduleReconnect();
      });
    } catch (err) {
      this.nativePort = null;
      this._updateState({
        connected: false,
        transport: 'disconnected',
        lastError: err.message,
      });
      this._scheduleReconnect();
    }
  }

  async _handleIncoming(msg) {
    if (!msg) return;

    if (msg.type === 'chunk') {
      const parts = this._chunks.get(msg.id) || [];
      parts[msg.index] = msg.data;
      this._chunks.set(msg.id, parts);
      if (parts.filter((p) => p !== undefined).length < msg.total) return;
      this._chunks.delete(msg.id);
      let whole;
      try {
        whole = JSON.parse(parts.join(''));
      } catch (err) {
        this._send({ type: 'tool_response', id: msg.id, ok: false, error: `A large request arrived damaged (${err.message}). Try again.` });
        return;
      }
      return this._handleIncoming(whole);
    }

    if (msg.type === 'pong') {
      if (this._pingSentAt > 0) {
        this._updateState({ lastPingMs: Math.max(1, Date.now() - this._pingSentAt) });
      }
      return;
    }

    if (msg.type === 'bridge_hello') {
      this._updateState({ sessions: msg.sessions || 0 });
      return;
    }

    if (msg.type === 'sessions_update') {
      const apps = Array.isArray(msg.sessions) ? msg.sessions.map((s) => s?.name).filter(Boolean) : [];
      this._updateState({ sessions: msg.count || 0, apps });
      return;
    }

    if (msg.type === 'tool_request') {
      try {
        const result = await this.onToolRequest(msg);
        this._send({
          type: 'tool_response',
          id: msg.id,
          ok: true,
          result,
        });
      } catch (err) {
        this._send({
          type: 'tool_response',
          id: msg.id,
          ok: false,
          error: err?.message || String(err),
        });
      }
    }
  }

  _send(obj) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(obj));
      return true;
    }
    if (this.nativePort) {
      try {
        this.nativePort.postMessage(obj);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  _closeAll() {
    this._chunks.clear();
    if (this.ws) {
      try {
        this.ws.close(1000, 'reconnecting');
      } catch {
        // ignore
      }
      this.ws = null;
    }
    if (this.nativePort) {
      try {
        this.nativePort.disconnect();
      } catch {
        // ignore
      }
      this.nativePort = null;
    }
  }

  _clearReconnectTimer() {
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }

  _scheduleReconnect() {
    this._clearReconnectTimer();
    const delay = Math.min(15000, 1000 * Math.pow(1.6, Math.min(this._reconnectAttempts, 6)));
    this._reconnectAttempts++;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this.connect();
    }, delay);
  }

  _updateState(patch) {
    this.state = { ...this.state, ...patch };
    this.onStateChange?.(this.state);
  }

  getState() {
    return { ...this.state };
  }
}

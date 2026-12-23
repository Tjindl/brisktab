import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { TOOL_SCHEMAS } from './tool-schemas.mjs';
import { ensureBridgeConfig, createId } from './protocol.mjs';
import { readFilesForUpload, saveGif } from './local-files.mjs';

// PROTOCOL_VERSION is the daemon/extension wire version; clients should see the release.
const PACKAGE_VERSION = JSON.parse(
  fs.readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')
).version;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DAEMON_SCRIPT = path.join(__dirname, 'bridge-daemon.mjs');

/**
 * IPC Client connecting an MCP Server process to the shared local BridgeDaemon.
 * Automatically spawns the BridgeDaemon in the background if not yet running.
 */
export class BridgeIpcClient {
  constructor({ ipcPath, sessionName = 'Agent', autoStartDaemon = true } = {}) {
    const cfg = ipcPath ? {} : ensureBridgeConfig();
    this.ipcPath = ipcPath || cfg.ipcPath;
    this.sessionName = sessionName;
    this.autoStartDaemon = autoStartDaemon;
    this.socket = null;
    this.sessionId = createId('sess');
    this.pending = new Map();
    this.connecting = null;
    this.buffer = '';
  }

  async ensureConnected() {
    if (this.socket && !this.socket.destroyed) return;
    if (this.connecting) return this.connecting;

    this.connecting = (async () => {
      try {
        await this._connectOnce();
      } catch {
        if (!this.autoStartDaemon) {
          throw new Error(`Could not connect to bridge daemon at ${this.ipcPath}`);
        }
        this._spawnDaemon();
        const deadline = Date.now() + 5000;
        let lastErr;
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 120));
          try {
            await this._connectOnce();
            return;
          } catch (err) {
            lastErr = err;
          }
        }
        throw lastErr || new Error('Timed out waiting for bridge daemon');
      }
    })();

    try {
      await this.connecting;
    } finally {
      this.connecting = null;
    }
  }

  _spawnDaemon() {
    const child = spawn(process.execPath, [DAEMON_SCRIPT], {
      detached: true,
      stdio: 'ignore',
      env: process.env,
    });
    child.unref();
  }

  _connectOnce() {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection(this.ipcPath);
      let settled = false;

      const fail = (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      };

      sock.once('error', fail);
      sock.once('connect', () => {
        sock.setNoDelay(true);
        this.socket = sock;
        this.buffer = '';

        sock.on('data', (chunk) => this._onData(chunk));
        sock.on('close', () => {
          this.socket = null;
          for (const entry of this.pending.values()) {
            entry.reject(new Error('Bridge daemon connection closed'));
          }
          this.pending.clear();
        });

        sock.write(
          JSON.stringify({
            type: 'register',
            role: 'mcp-client',
            sessionId: this.sessionId,
            name: this.sessionName,
          }) + '\n'
        );

        settled = true;
        resolve();
      });
    });
  }

  _onData(chunk) {
    this.buffer += chunk.toString('utf8');
    let idx;
    while ((idx = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;

      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }

      if ((msg.type === 'tool_result' || msg.type === 'status_result') && msg.id) {
        const entry = this.pending.get(msg.id);
        if (!entry) continue;
        this.pending.delete(msg.id);
        if (msg.type === 'status_result') {
          entry.resolve(msg.result);
        } else if (msg.ok) {
          entry.resolve(msg.result);
        } else {
          entry.reject(new Error(msg.error || 'Tool call failed'));
        }
      }
    }
  }

  async callTool(tool, args = {}, timeoutMs = 45000) {
    await this.ensureConnected();
    const id = createId('rpc');
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.write(
        JSON.stringify({ type: 'tool_call', id, tool, args, timeoutMs }) + '\n'
      );
    });
  }

  async close() {
    if (this.socket) {
      this.socket.end();
      this.socket = null;
    }
  }
}

/**
 * Zero-dependency MCP JSON-RPC 2.0 Stdio Server.
 */
export class BrisktabMcpServer {
  constructor({ stdin = process.stdin, stdout = process.stdout, bridgeClient = null } = {}) {
    this.stdin = stdin;
    this.stdout = stdout;
    this.bridge = bridgeClient || new BridgeIpcClient();
    this.buffer = '';
  }

  start() {
    // Proactively warm up daemon connection in background so first tool call is instant
    this.bridge.ensureConnected().catch(() => {});

    this.stdin.setEncoding('utf8');
    this.stdin.on('data', (chunk) => this._onChunk(chunk));
    this.stdin.on('end', () => {
      this.bridge.close().catch(() => {});
    });
  }

  /**
   * Tool call plus the Node-side steps the extension can't do itself: read local files for
   * upload_file, and write exported GIFs to disk (returning a path, not megabytes of base64).
   */
  async runTool(toolName, toolArgs) {
    let args = toolArgs;
    if (toolName === 'upload_file' && Array.isArray(args.paths) && args.paths.length) {
      args = { ...args, files: await readFilesForUpload(args.paths) };
    }
    const result = await this.bridge.callTool(toolName, args);
    if (toolName === 'record_gif' && args.action === 'export' && result?.gifBase64) {
      const { gifBase64, ...rest } = result;
      const savedTo = await saveGif(gifBase64, args.path);
      return { ...rest, savedTo };
    }
    return result;
  }

  _send(msg) {
    this.stdout.write(JSON.stringify(msg) + '\n');
  }

  _sendError(id, code, message, data) {
    const err = { code, message };
    if (data !== undefined) err.data = data;
    this._send({ jsonrpc: '2.0', id: id ?? null, error: err });
  }

  _onChunk(chunk) {
    this.buffer += chunk;
    let idx;
    while ((idx = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, idx).replace(/\r$/, '').trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;

      let req;
      try {
        req = JSON.parse(line);
      } catch {
        this._sendError(null, -32700, 'Parse error');
        continue;
      }

      this._handleMessage(req).catch((err) => {
        if (req && req.id !== undefined) {
          this._sendError(req.id, -32603, err.message || 'Internal error');
        }
      });
    }
  }

  async _handleMessage(req) {
    if (!req || req.jsonrpc !== '2.0') {
      if (req?.id !== undefined) {
        this._sendError(req.id, -32600, 'Invalid Request');
      }
      return;
    }

    const { id, method, params } = req;

    // Notifications have no id and require no response
    if (id === undefined) {
      return;
    }

    if (method === 'initialize') {
      const requestedVersion = params?.protocolVersion || '2025-03-26';
      this._send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: requestedVersion,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: 'brisktab',
            version: PACKAGE_VERSION,
          },
        },
      });
      return;
    }

    if (method === 'ping') {
      this._send({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      this._send({
        jsonrpc: '2.0',
        id,
        result: { tools: TOOL_SCHEMAS },
      });
      return;
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      const valid = TOOL_SCHEMAS.some((t) => t.name === toolName);
      if (!valid) {
        this._sendError(id, -32602, `Unknown tool: ${toolName}`);
        return;
      }

      try {
        const result = await this.runTool(toolName, toolArgs);
        const content = formatMcpToolContent(toolName, result);
        this._send({
          jsonrpc: '2.0',
          id,
          result: { content, isError: false },
        });
      } catch (err) {
        this._send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `Error executing ${toolName}: ${err.message}` }],
            isError: true,
          },
        });
      }
      return;
    }

    this._sendError(id, -32601, `Method not found: ${method}`);
  }
}

export function formatMcpToolContent(toolName, result) {
  if (!result) {
    return [{ type: 'text', text: 'OK' }];
  }

  // Screenshots return an MCP image block + optional Set-of-Marks legend/metadata text
  if (toolName === 'screenshot' && result.imageBase64) {
    const blocks = [
      {
        type: 'image',
        data: result.imageBase64,
        mimeType: result.mimeType || 'image/jpeg',
      },
    ];
    const meta = [];
    if (result.width && result.height) {
      const kind = result.region
        ? `Zoomed region [${result.region.join(', ')}] at ${result.zoom}x: ${result.width}x${result.height}px`
        : `Viewport ${result.width}x${result.height} (image px = CSS px, use directly as click x/y)`;
      meta.push(`${kind}; id=${result.screenshotId || '?'}; ${result.bytes || 0} bytes; ${result._bridgeLatencyMs || 0}ms`);
    }
    if (result.legend) {
      meta.push('Set-of-Marks Legend:\n' + result.legend);
    }
    if (meta.length > 0) {
      blocks.push({ type: 'text', text: meta.join('\n\n') });
    }
    return blocks;
  }

  // Prefer pre-formatted compact text output (read_page, extract_text, diff snapshots)
  if (typeof result.text === 'string') {
    const suffix =
      result.savedPercent > 0
        ? `\n[diff saved ~${result.savedTokens} tokens (${result.savedPercent}%), ${result._bridgeLatencyMs || 0}ms]`
        : '';
    return [{ type: 'text', text: result.text + suffix }];
  }

  return [{ type: 'text', text: JSON.stringify(result, null, 2) }];
}

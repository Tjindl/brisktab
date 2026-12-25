import net from 'node:net';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { TOOL_SCHEMAS } from './tool-schemas.mjs';
import { ensureBridgeConfig, createId, spawnBridgeDaemon, lastBridgeError } from './protocol.mjs';
import { checkToolArgs } from './tool-args.mjs';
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
        const spawnedAt = Date.now();
        this._spawnDaemon();
        const deadline = spawnedAt + 5000;
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 120));
          try {
            await this._connectOnce();
            return;
          } catch {
            // A bridge that failed to start says why in its log; stop waiting once it has.
            const why = lastBridgeError({ sinceMs: spawnedAt - 1000 });
            if (why) throw new Error(`Brisktab's bridge won't start: ${why}`);
          }
        }
        throw new Error(
          "Brisktab's bridge didn't start within 5 seconds. Ask the user to run npx brisktab doctor in a terminal and share what it says."
        );
      }
    })();

    try {
      await this.connecting;
    } finally {
      this.connecting = null;
    }
  }

  _spawnDaemon() {
    spawnBridgeDaemon(DAEMON_SCRIPT);
  }

  /** The app this server runs in (from MCP initialize), so the user can tell sessions apart and turn one off. */
  setClientName(name) {
    if (!name || name === this.sessionName) return;
    this.sessionName = name;
    if (this.socket && !this.socket.destroyed) {
      this.socket.write(JSON.stringify({ type: 'session_info', name }) + '\n');
    }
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
            clearTimeout(entry.timer);
            entry.reject(
              new Error(
                entry.tool
                  ? `Brisktab's bridge stopped while running ${entry.tool}. The action may or may not have happened: ` +
                      'check the page with read_page or screenshot before trying again. The bridge restarts by itself on the next call.'
                  : "Brisktab's bridge stopped. It restarts by itself on the next call."
              )
            );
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
        clearTimeout(entry.timer);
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
      // The bridge times calls out itself; this only catches a bridge that stopped answering.
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Brisktab's bridge didn't answer ${tool} within ${Math.round(timeoutMs / 1000) + 10} s. Try again; if it keeps happening, ask the user to run npx brisktab doctor.`));
      }, timeoutMs + 10000);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer, tool });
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
      this.bridge.setClientName?.(appName(params?.clientInfo?.name));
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
      const schema = TOOL_SCHEMAS.find((t) => t.name === toolName);
      if (!schema) {
        this._sendError(id, -32602, `Unknown tool: ${toolName}. Brisktab's tools are: ${TOOL_SCHEMAS.map((t) => t.name).join(', ')}.`);
        return;
      }
      const { args: toolArgs, error: argsError } = checkToolArgs(schema, params?.arguments);
      if (argsError) {
        this._send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: argsError }], isError: true } });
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

/** A readable name for the app an MCP client reports in initialize (clientInfo.name). */
export function appName(clientName) {
  const raw = String(clientName || '').trim();
  if (!raw) return '';
  const known = [
    [/claude-code/i, 'Claude Code'],
    [/^claude-ai$/i, 'Claude Desktop'],
    [/antigravity/i, 'Antigravity'],
    [/cursor/i, 'Cursor'],
    [/windsurf/i, 'Windsurf'],
    [/gemini/i, 'Gemini CLI'],
    [/codex/i, 'Codex'],
    [/visual studio code|vscode/i, 'VS Code'],
  ];
  const hit = known.find(([re]) => re.test(raw));
  if (hit) return hit[1];
  return raw.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()).slice(0, 40);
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

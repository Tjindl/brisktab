/**
 * Minimal MCP stdio client (newline-delimited JSON-RPC), so every backend is driven the same way an
 * agent drives it: a separate process, over stdio. No dependencies.
 */
import { spawn } from 'node:child_process';

export class McpClient {
  constructor({ command, args = [], env = {}, cwd, name = 'mcp' }) {
    this.name = name;
    this.proc = spawn(command, args, { env: { ...process.env, ...env }, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    this.seq = 0;
    this.pending = new Map();
    this.stderr = '';
    let buf = '';
    this.proc.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id != null && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result);
        } else if (msg.method && msg.id != null) {
          // Server-to-client request (e.g. roots/list): answer minimally.
          this.write({ jsonrpc: '2.0', id: msg.id, result: msg.method === 'roots/list' ? { roots: [] } : {} });
        }
      }
    });
    this.proc.stderr.on('data', (d) => (this.stderr = (this.stderr + d).slice(-4000)));
    this.exited = new Promise((r) => this.proc.on('exit', r));
  }

  write(obj) {
    this.proc.stdin.write(JSON.stringify(obj) + '\n');
  }

  request(method, params = {}, timeoutMs = 120000) {
    const id = ++this.seq;
    this.write({ jsonrpc: '2.0', id, method, params });
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${this.name}: ${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => (clearTimeout(t), resolve(v)),
        reject: (e) => (clearTimeout(t), reject(e)),
      });
    });
  }

  async init() {
    await this.request('initialize', { protocolVersion: '2025-06-18', capabilities: { roots: {} }, clientInfo: { name: 'brisktab-bench', version: '1' } }, 60000);
    this.write({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const { tools } = await this.request('tools/list');
    this.tools = tools;
    return tools;
  }

  /** Calls a tool and returns { ms, text, isError, bytes }. Text is the joined text content. */
  async call(name, args = {}, timeoutMs = 120000) {
    const t = performance.now();
    const r = await this.request('tools/call', { name, arguments: args }, timeoutMs);
    const ms = performance.now() - t;
    const parts = r.content || [];
    const text = parts.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
    const bytes = JSON.stringify(parts).length;
    return { ms, text, isError: !!r.isError, bytes, images: parts.filter((p) => p.type === 'image').length };
  }

  async close() {
    try {
      this.proc.stdin.end();
    } catch {}
    const killer = setTimeout(() => this.proc.kill('SIGKILL'), 3000);
    await this.exited;
    clearTimeout(killer);
  }
}

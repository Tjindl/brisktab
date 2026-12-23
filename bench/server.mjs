/**
 * Benchmark site and grader. Serves bench/site/ and records what pages report through
 * POST /__event, so tasks are graded on what actually happened in the page, not on what an
 * agent says happened. Only fake data; nothing leaves 127.0.0.1.
 *
 *   GET  /__events          events since the last reset (JSON)
 *   POST /__reset           clear events
 *   POST /__event           { task, type, data } from a page
 *   GET  /api/report        always 500 (debugging task)
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SITE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'site');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };

export async function startBenchServer({ port = 0 } = {}) {
  let events = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const send = (code, body, type = 'application/json') => {
      res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    };
    if (url.pathname === '/__events') return send(200, events);
    if (url.pathname === '/__reset') {
      events = [];
      return send(200, { ok: true });
    }
    if (url.pathname === '/__event' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        try {
          events.push({ ...JSON.parse(body), at: Date.now() });
        } catch {}
        send(200, { ok: true });
      });
      return;
    }
    if (url.pathname === '/api/report') return send(500, { error: 'report service unavailable' });
    if (url.pathname === '/api/save') return void setTimeout(() => send(200, { ok: true }), 50);
    if (url.pathname === '/api/search') {
      const q = (url.searchParams.get('q') || '').toLowerCase().trim();
      const all = JSON.parse(fs.readFileSync(path.join(SITE, 'catalog.json'), 'utf8'));
      const words = q.split(/\s+/).filter(Boolean);
      const hits = words.length ? all.filter((p) => words.every((w) => p.toLowerCase().includes(w))) : [];
      setTimeout(() => send(200, hits), 400);
      return;
    }
    let file = path.join(SITE, decodeURIComponent(url.pathname));
    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
    if (!file.startsWith(SITE) || !fs.existsSync(file)) return send(404, 'Not found', 'text/plain');
    send(200, fs.readFileSync(file), TYPES[path.extname(file)] || 'application/octet-stream');
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    reset: () => (events = []),
    events: () => events,
    close: () => new Promise((r) => server.close(r)),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const s = await startBenchServer({ port: Number(process.argv[2]) || 0 });
  console.log(s.base);
}

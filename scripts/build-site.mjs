#!/usr/bin/env node
/**
 * Builds the GitHub Pages site into _site/:
 *   - copies site/ and the extension icon,
 *   - stamps the version from package.json,
 *   - generates the tool reference in docs.html from server/tool-schemas.mjs, so the docs list
 *     exactly the tools and parameters the MCP server sends,
 *   - renders PRIVACY.md as privacy.html (the Chrome Web Store needs a public policy URL),
 *   - draws the benchmark page and the landing page's summary from bench/results/tool-bench.json.
 *   - adds a content hash to the styles' and scripts' addresses, so a page never runs with the
 *     ones a browser kept from an earlier version of the site.
 * Zero dependencies, like the rest of the project.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOOL_SCHEMAS } from '../server/tool-schemas.mjs';
import { benchmarkView, benchmarkHtml, raceHtml, statsHtml } from './benchmark-chart.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.join(root, 'site');
const out = path.join(root, '_site');
const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// ---------------------------------------------------------------- tool reference

const GROUPS = [
  ['Tabs, windows and browsers', ['tabs_list', 'tab_create', 'tab_close', 'tab_focus', 'resize_window', 'list_browsers', 'select_browser']],
  ['Navigation and waiting', ['navigate', 'wait_for']],
  ['Reading the page', ['read_page', 'read_tabs_batch', 'extract_text', 'find_elements', 'screenshot']],
  ['Acting on the page', ['click', 'type_text', 'press_key', 'scroll', 'select_option', 'drag', 'upload_file', 'handle_dialog', 'batch_actions']],
  ['Browser data', ['history_search', 'bookmarks_search', 'downloads']],
  ['Recording', ['record_gif']],
  ['Debugging', ['execute_js', 'inspect_console', 'inspect_network', 'cdp_command']],
];

function typeOf(p) {
  if (p.enum) return p.enum.map((v) => JSON.stringify(v)).join(' | ');
  if (p.type === 'array') return `${p.items?.type === 'object' ? 'object' : p.items?.type || 'any'}[]`;
  return p.type || 'any';
}

function paramList(schema) {
  const props = schema.inputSchema?.properties || {};
  const required = new Set(schema.inputSchema?.required || []);
  const names = Object.keys(props).filter((n) => n !== 'tab_id');
  if (!names.length) return '<span class="params">No parameters.</span>';
  return `<ul class="params">${names
    .map((n) => {
      const p = props[n];
      return `<li><code>${esc(n)}</code> <span>${esc(typeOf(p))}${required.has(n) ? ', required' : ''}</span>${p.description ? `: ${esc(p.description)}` : ''}</li>`;
    })
    .join('')}</ul>`;
}

function toolsHtml() {
  const byName = new Map(TOOL_SCHEMAS.map((t) => [t.name, t]));
  const listed = new Set(GROUPS.flatMap(([, names]) => names));
  const missing = TOOL_SCHEMAS.map((t) => t.name).filter((n) => !listed.has(n));
  const unknown = [...listed].filter((n) => !byName.has(n));
  if (missing.length || unknown.length) {
    throw new Error(`Tool groups out of date. Ungrouped: ${missing.join(', ') || 'none'}; unknown: ${unknown.join(', ') || 'none'}`);
  }
  return GROUPS.map(
    ([title, names]) => `<h3 class="tool-group">${esc(title)}</h3>
<table class="tools"><thead><tr><th>Tool</th><th>What it does</th></tr></thead><tbody>
${names
  .map((n) => {
    const t = byName.get(n);
    return `<tr id="tool-${esc(n)}"><td><code>${esc(n)}</code></td><td>${esc(t.description)}${paramList(t)}</td></tr>`;
  })
  .join('\n')}
</tbody></table>`
  ).join('\n');
}

// ---------------------------------------------------------------- markdown (only what PRIVACY.md uses)

function inline(s) {
  return esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*]+)\*/g, '<em>$1</em>')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>');
}

function markdown(md) {
  const html = [];
  let list = null;
  let para = [];
  const flushPara = () => {
    if (para.length) html.push(`<p>${inline(para.join(' '))}</p>`);
    para = [];
  };
  const flushList = () => {
    if (list) html.push(`<ul>${list.map((li) => `<li>${inline(li)}</li>`).join('')}</ul>`);
    list = null;
  };
  for (const raw of md.split('\n')) {
    const line = raw.trimEnd();
    const h = line.match(/^(#{1,3}) (.*)$/);
    const li = line.match(/^- (.*)$/);
    if (h) {
      flushPara();
      flushList();
      const level = h[1].length;
      const id = h[2].toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      html.push(`<h${level}${level > 1 ? ` id="${id}"` : ''}>${inline(h[2])}</h${level}>`);
    } else if (li) {
      flushPara();
      (list ||= []).push(li[1]);
    } else if (!line) {
      flushPara();
      flushList();
    } else if (list) {
      list[list.length - 1] += ' ' + line.trim();
    } else {
      para.push(line.trim());
    }
  }
  flushPara();
  flushList();
  return html.join('\n');
}

function privacyPage() {
  const docs = fs.readFileSync(path.join(src, 'docs.html'), 'utf8');
  const head = docs.slice(0, docs.indexOf('<div class="doc">'));
  const foot = docs.slice(docs.indexOf('<footer class="foot">'));
  return (
    head
      .replace(/<title>.*?<\/title>/, '<title>Brisktab privacy policy</title>')
      .replace(/<meta name="description"[^>]*>/, '<meta name="description" content="What Brisktab does with your data: nothing leaves your computer through it." />')
      .replace(' aria-current="page"', '')
      .replace('<a class="tab" href="privacy.html">', '<a class="tab" href="privacy.html" aria-current="page">')
      .replace('/brisktab/docs.html</span>', '/brisktab/privacy.html</span>') +
    `<div class="doc single"><article class="prose" id="content">\n${markdown(fs.readFileSync(path.join(root, 'PRIVACY.md'), 'utf8'))}\n</article></div>\n` +
    foot
  );
}

// ---------------------------------------------------------------- support links

/**
 * Support links from .github/FUNDING.yml, the same file GitHub reads for the Sponsor button, so
 * there's one place to fill in. Commented-out or placeholder entries are ignored.
 */
function supportHtml() {
  const file = path.join(root, '.github', 'FUNDING.yml');
  if (!fs.existsSync(file)) return '';
  const cfg = {};
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^([a-z_]+):\s*([A-Za-z0-9_-]+)\s*$/);
    if (m && !/^YOUR_/.test(m[2])) cfg[m[1]] = m[2];
  }
  const links = [
    cfg.patreon && `<a href="https://www.patreon.com/${esc(cfg.patreon)}">Patreon</a>`,
    cfg.buy_me_a_coffee && `<a href="https://www.buymeacoffee.com/${esc(cfg.buy_me_a_coffee)}">Buy Me a Coffee</a>`,
  ].filter(Boolean);
  if (!links.length) return '';
  return `<p class="support">Brisktab is free. If it saves you time, you can support its development on ${links.join(' or ')}.</p>`;
}

// ---------------------------------------------------------------- build

fs.rmSync(out, { recursive: true, force: true });
fs.cpSync(src, out, { recursive: true });
fs.copyFileSync(path.join(root, 'extension', 'icons', 'icon-128.png'), path.join(out, 'assets', 'icon-128.png'));

const stamp = (html) => html.replace(/<span data-version>[^<]*<\/span>/g, `<span data-version>${esc(version)}</span>`);
for (const f of fs.readdirSync(out).filter((f) => f.endsWith('.html'))) {
  const p = path.join(out, f);
  let html = stamp(fs.readFileSync(p, 'utf8')).replace('<!-- SUPPORT -->', supportHtml());
  if (f === 'benchmarks.html' || f === 'index.html') {
    const marker = f === 'index.html' ? '<!-- BENCHMARK_SUMMARY -->' : '<!-- BENCHMARK -->';
    if (!html.includes(marker)) throw new Error(`${f} lost its ${marker} marker`);
    const view = benchmarkView();
    if (f === 'index.html') {
      if (!html.includes('<!-- BENCHMARK_RACE -->')) throw new Error('index.html lost its <!-- BENCHMARK_RACE --> marker');
      html = html.replace('<!-- BENCHMARK_RACE -->', raceHtml(view));
    }
    html = html
      .replace(marker, f === 'index.html' ? statsHtml(view, { compact: true }) : benchmarkHtml(view))
      .replace('<!-- BENCHMARK_REPS -->', String(view.reps))
      .replace('<!-- BENCHMARK_MACHINE -->', view.machine ? `${view.machine}, ${view.date}` : view.date);
  }
  if (f === 'docs.html') {
    if (!html.includes('<!-- TOOLS -->')) throw new Error('docs.html lost its <!-- TOOLS --> marker');
    html = html.replace('<!-- TOOLS -->', toolsHtml());
  }
  fs.writeFileSync(p, html);
}
fs.writeFileSync(path.join(out, 'privacy.html'), stamp(privacyPage()).replace('<!-- SUPPORT -->', supportHtml()));
for (const f of fs.readdirSync(out).filter((f) => f.endsWith('.html'))) {
  const p = path.join(out, f);
  const html = fs.readFileSync(p, 'utf8').replace(/"(assets\/[\w-]+\.(?:css|js))"/g, (_, file) => {
    const hash = crypto.createHash('sha256').update(fs.readFileSync(path.join(out, file))).digest('hex').slice(0, 10);
    return `"${file}?v=${hash}"`;
  });
  fs.writeFileSync(p, html);
}
fs.writeFileSync(path.join(out, '.nojekyll'), '');

console.log(`Built _site/ for Brisktab ${version}: ${fs.readdirSync(out).filter((f) => f.endsWith('.html')).join(', ')}`);

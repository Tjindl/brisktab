#!/usr/bin/env node
/**
 * Agent-level benchmark: real Antigravity agent runs (agy -p) on the tasks in bench/tasks.mjs, once
 * per browser tool, with the same model and prompts. Graded by what the pages report, not by the
 * agent's claims.
 *
 *   node bench/agent-bench.mjs --backends brisktab,devtools,playwright --reps 3
 *        [--tasks pricing,docs,...] [--model gemini-4-neon-medium] [--out bench/results/agent-runs.jsonl]
 *        [--streams DIR]   (also save agy's raw event stream per run, for debugging)
 *
 * Results are appended one line per run, and runs already in the file are skipped, so a long
 * benchmark can be resumed. Every tool runs against a throwaway Chrome for Testing profile.
 *
 * Antigravity's built-in browser tools are not included: agy only offers them when the Antigravity
 * app provides a browser host, and a headless `agy -p` run has none ("No browser is available here").
 *
 * Needs the same BENCH_* variables as bench/backends.mjs, and the agy CLI (AGY, default
 * ~/.gemini/bin/agy). Every tool, Brisktab included, is added the same way with `agy mcp add` while
 * the installed Brisktab plugin is switched off, so each competes on its own MCP server and tool
 * descriptions alone. (Loading the plugin in --no-server mode was unreliable: some runs started
 * without it.) Both changes are undone afterwards, also on failure or Ctrl-C.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { BACKENDS } from './backends.mjs';
import { McpClient } from './mcp-client.mjs';
import { startBenchServer } from './server.mjs';
import { TASKS } from './tasks.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const arg = (name, def) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : def;
};
const AGY = process.env.AGY || path.join(os.homedir(), '.gemini/bin/agy');
const MODEL = arg('--model', 'gemini-4-neon-medium');
const REPS = Number(arg('--reps', 3));
const BACKEND_IDS = arg('--backends', 'brisktab,devtools,playwright').split(',');
const TASK_IDS = arg('--tasks', TASKS.map((t) => t.id).join(',')).split(',');
const OUT = arg('--out', path.join(HERE, 'results', 'agent-runs.jsonl'));
const TIMEOUT_S = Number(arg('--timeout', 300));
const STREAMS = arg('--streams', '');
const RETRIES = 3; // for runs where the model service stalled or errored, never for task failures
const MODEL_STALL_MS = 120000; // no event for this long after a finished step = the model request hung
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const agy = (...a) => execFileSync(AGY, a, { encoding: 'utf8', timeout: 120000, stdio: ['ignore', 'pipe', 'pipe'] });
const setPlugin = (on) => {
  try {
    agy('plugin', on ? 'enable' : 'disable', 'brisktab');
  } catch (e) {
    console.error(`could not ${on ? 'enable' : 'disable'} the brisktab plugin: ${e.message}`);
  }
};

/** Lists a server's tools with our own MCP client, so permissions can name each one. */
async function toolNames(mcp) {
  const c = new McpClient({ ...mcp, name: 'list' });
  try {
    return (await c.init()).map((t) => t.name);
  } finally {
    c.close();
  }
}

/**
 * How each tool is wired into the agent. `server` is the MCP server name as agy reports it in
 * call_mcp_tool steps. Only that server's tools are allowed: headless runs deny everything else,
 * so the agent can't fall back to the terminal or another tool. (agy did not accept a wildcard.)
 */
const AGENT_SETUP = {
  brisktab: { label: 'Brisktab', server: 'benchbrisktab', start: () => BACKENDS.brisktab.start() },
  devtools: { label: 'Chrome DevTools MCP', server: 'benchdevtools', start: () => BACKENDS.devtools.start() },
  playwright: { label: 'Playwright MCP (extension mode)', server: 'benchplaywright', start: () => BACKENDS.playwright.start() },
};

/** Registers a backend's MCP server with agy for the duration of its runs. */
function addMcp(name, mcp) {
  const envFlags = Object.entries(mcp.env || {}).flatMap(([k, v]) => ['--env', `${k}=${v}`]);
  // agy has no per-server working directory, so wrap the command to start in the throwaway folder
  // (Playwright MCP writes snapshot files into its working directory).
  const cmd = mcp.cwd ? ['/bin/sh', '-c', 'cd "$0" && exec "$@"', mcp.cwd, mcp.command, ...mcp.args] : [mcp.command, ...mcp.args];
  agy('mcp', 'add', ...envFlags, name, '--', ...cmd);
}
function removeMcp(name) {
  try {
    agy('mcp', 'remove', name);
  } catch {}
}

/** Closes every tab but one in a throwaway browser, so runs don't pile up tabs. */
async function tidyTabs(cdp) {
  if (!cdp) return;
  try {
    const { targetInfos } = await cdp.send('Target.getTargets');
    const pages = targetInfos.filter((t) => t.type === 'page' && !t.url.startsWith('chrome-extension://'));
    for (const p of pages.slice(1)) await cdp.send('Target.closeTarget', { targetId: p.targetId }).catch(() => {});
    if (pages[0]) {
      const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: pages[0].targetId, flatten: true });
      await cdp.send('Page.navigate', { url: 'about:blank' }, sessionId).catch(() => {});
      await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
    }
  } catch {}
}

function runAgy({ prompt, allow, cwd }) {
  const settings = JSON.stringify({ permissions: { allow } });
  // --no-server: a fresh embedded server per run, so each run cold-starts its MCP server the same way.
  const args = ['-p', prompt, '--output-format', 'stream-json', '--print-timeout', `${TIMEOUT_S}s`, '--model', MODEL, '--settings', settings, '--no-server'];
  return new Promise((resolve) => {
    const t0 = performance.now();
    const p = spawn(AGY, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let last = performance.now();
    let toolActive = false;
    let stalled = false;
    p.stdout.on('data', (d) => {
      out += d;
      last = performance.now();
      // A tool step that is still ACTIVE is the tool's time; anything else is waiting on the model.
      const m = String(d).match(/"state": ?"(ACTIVE|DONE|ERROR)", ?"step_type": ?"tool"/g);
      if (m) toolActive = m.at(-1).includes('ACTIVE');
    });
    p.stderr.on('data', (d) => (err = (err + d).slice(-3000)));
    const watchdog = setInterval(() => {
      if (!toolActive && !stalled && performance.now() - last > MODEL_STALL_MS) {
        stalled = true;
        p.kill('SIGTERM');
        setTimeout(() => p.kill('SIGKILL'), 10000).unref();
      }
    }, 5000);
    const killer = setTimeout(() => p.kill('SIGKILL'), (TIMEOUT_S + 60) * 1000);
    p.on('exit', (code) => {
      clearInterval(watchdog);
      clearTimeout(killer);
      resolve({ code, out, err, stalled, wallMs: performance.now() - t0 });
    });
  });
}

/** The last finished step of a run, e.g. "tool:click" or "agent_response". */
function lastStep(out) {
  let last = 'none';
  for (const line of out.split('\n')) {
    try {
      const su = JSON.parse(line).step_update;
      if (su && su.state !== 'ACTIVE') last = su.step_type === 'tool' ? `tool:${su.tool_info?.parameters?.ToolName || su.tool_info?.name}` : su.step_type;
    } catch {}
  }
  return last;
}

/** Pulls metrics out of agy's stream-json output. */
function parseStream(out, server) {
  const steps = [];
  let result = null;
  for (const line of out.split('\n')) {
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    const su = e.step_update;
    if (su?.step_type === 'tool' && su.state !== 'ACTIVE') {
      const p = su.tool_info?.parameters || {};
      steps.push({ tool: su.tool_info?.name, server: p.ServerName, mcpTool: p.ToolName, state: su.state, s: su.duration_seconds || 0 });
    }
    if (e.event === 'result') result = e.result;
  }
  const isBrowser = (s) => s.tool === 'call_mcp_tool' && s.server === server;
  // Size of the agent's first prompt: about 7k tokens when agy started the turn without the tool's
  // MCP server loaded, about 13k with it (measured on this setup).
  let firstPrompt = null;
  for (const line of out.split('\n')) {
    try {
      const su = JSON.parse(line).step_update;
      if (su?.step_type === 'agent_response' && su.state === 'DONE') {
        firstPrompt = (su.usage?.input_tokens || 0) + (su.usage?.cache_read_tokens || 0);
        break;
      }
    } catch {}
  }
  const browserSteps = steps.filter(isBrowser);
  return {
    status: result?.status ?? 'NO_RESULT',
    answer: result?.response ?? '',
    agentSeconds: result?.duration_seconds ?? null,
    usage: result?.usage ?? null,
    denied: result?.denied_actions ?? [],
    toolSteps: steps.length,
    firstPrompt,
    browserCalls: browserSteps.length,
    browserErrors: browserSteps.filter((s) => s.state === 'ERROR').length,
    browserSeconds: browserSteps.reduce((n, s) => n + s.s, 0),
    otherTools: [...new Set(steps.filter((s) => !isBrowser(s)).map((s) => s.tool))],
    calls: browserSteps.map((s) => s.mcpTool || s.tool),
  };
}

const done = new Set();
if (fs.existsSync(OUT)) {
  for (const l of fs.readFileSync(OUT, 'utf8').split('\n').filter(Boolean)) {
    const r = JSON.parse(l);
    done.add(`${r.backend}|${r.task}|${r.rep}`);
  }
}
fs.mkdirSync(path.dirname(OUT), { recursive: true });

const site = await startBenchServer();
let restorePlugin = false;
const cleanup = () => {
  if (restorePlugin) setPlugin(true);
  restorePlugin = false;
  for (const s of Object.values(AGENT_SETUP)) removeMcp(s.server);
};
let current = null; // the running backend, so an interrupt also closes its browser
const interrupt = async (code) => {
  cleanup();
  await current?.stop?.().catch(() => {});
  process.exit(code);
};
process.on('SIGINT', () => interrupt(130));
process.on('SIGTERM', () => interrupt(143));

try {
  // Rounds: every tool does round 1, then round 2, ..., so a slow hour for the model service is
  // spread across tools instead of landing on one.
  for (let round = 1; round <= REPS; round++) for (const bid of BACKEND_IDS) {
    const setup = AGENT_SETUP[bid];
    const todo = TASK_IDS.filter((tid) => !done.has(`${bid}|${tid}|${round}`)).map((tid) => ({ tid, rep: round }));
    if (!todo.length) continue;
    console.log(`\n== Round ${round}, ${setup.label}: ${todo.length} runs`);
    setPlugin(false);
    restorePlugin = true;
    const b = (current = await setup.start());
    // Its tools, plus opening pages on the local benchmark site only.
    const allow = [...(await toolNames(b.mcp)).map((t) => `mcp(${setup.server}/${t})`), 'execute_url(127.0.0.1)'];
    addMcp(setup.server, b.mcp);
    try {
      for (const { tid, rep } of todo) {
        const task = TASKS.find((t) => t.id === tid);
        const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-agent-'));
        const prompt = `Use the browser for this task, not the terminal. Open ${site.base}${task.path} — ${task.prompt}`;
        let run;
        let m;
        let retries = 0;
        const stalls = []; // where each retried attempt stopped, to show whether stalls favour one tool
        for (;;) {
          site.reset();
          await tidyTabs(b.cdp);
          run = await runAgy({ prompt, allow, cwd });
          await sleep(500);
          m = parseStream(run.out, setup.server);
          const toolsMissing = m.firstPrompt != null && m.firstPrompt < 10000 && m.browserCalls === 0;
          // Longer than the hard kill timer is only possible if the machine slept and paused it.
          const slept = run.wallMs > (TIMEOUT_S + 90) * 1000;
          const infra = run.stalled || !m.usage?.total_tokens || toolsMissing || slept;
          if (!infra || retries >= RETRIES) break;
          stalls.push(slept ? 'machine-slept' : toolsMissing ? 'tools-not-loaded' : lastStep(run.out));
          retries++;
          const why = { 'machine-slept': 'the machine slept during the run', 'tools-not-loaded': 'agy started without the MCP server' }[stalls.at(-1)];
          console.log(`  ${tid} #${rep}: ${why || `model service ${run.stalled ? 'stalled' : 'did not answer'}`} (${m.status}), retrying in 30 s`);
          await sleep(30000);
        }
        if (STREAMS) fs.mkdirSync(STREAMS, { recursive: true }), fs.writeFileSync(path.join(STREAMS, `${bid}-${tid}-${rep}.jsonl`), run.out);
        const events = site.events();
        let pass = false;
        try {
          pass = !!task.grade({ answer: m.answer, events });
        } catch {}
        const rec = { backend: bid, task: tid, kind: task.kind, rep, model: MODEL, pass, wallMs: Math.round(run.wallMs), exit: run.code, retries, stalls, modelStalled: run.stalled, ...m, at: new Date().toISOString() };
        if (!m.usage && run.err) rec.stderr = run.err.slice(-400);
        fs.appendFileSync(OUT, JSON.stringify(rec) + '\n');
        fs.rmSync(cwd, { recursive: true, force: true });
        console.log(
          `  ${tid.padEnd(9)} #${rep} ${pass ? 'PASS' : 'fail'} ${(run.wallMs / 1000).toFixed(1).padStart(6)} s  ${String(m.browserCalls).padStart(2)} browser calls (${m.browserErrors} err)  ${m.usage?.total_tokens ?? '?'} tokens  ${m.status}${m.denied.length ? '  denied:' + JSON.stringify(m.denied) : ''}`
        );
      }
    } finally {
      removeMcp(setup.server);
      await b.stop?.();
      current = null;
      cleanup();
    }
  }
} finally {
  cleanup();
  await site.close();
}
process.exit(0);

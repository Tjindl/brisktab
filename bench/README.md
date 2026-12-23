# Benchmarks

How fast and how reliably an AI agent can use a browser through Brisktab, compared with the
other ways an Antigravity agent can drive Chrome. The numbers are in [RESULTS.md](RESULTS.md);
this page explains how they were measured and what they do and don't show.

## What is compared

| Tool | How it reaches the browser | Version tested |
|---|---|---|
| **Brisktab** | This repository: Chrome extension + local MCP bridge | 1.4.0 |
| **Antigravity built-in browser tools** | `browser_*` tools built into the Antigravity agent, the approach Antigravity uses without Brisktab | not measured, see below |
| **Chrome DevTools MCP** | Google's MCP server, attached to a running Chrome over remote debugging (what Antigravity's `/browser` setup does) | 1.12.0 |
| **Playwright MCP, extension mode** | Microsoft's MCP server driving your Chrome through its "Playwright MCP Bridge" extension | MCP 0.0.88, extension 0.7.0 |

**Antigravity's built-in browser tools could not be measured.** The CLI lists them, but it only enables them when
the Antigravity app provides a browser host. In a headless `agy -p` run there is none: the agent answers that it
has no browser, and with `--no-server` the turn hangs. Measuring them would mean typing every prompt into the
IDE by hand, so they have no column. Chrome DevTools MCP stands in for the "attach to Chrome over remote
debugging" approach.

Left out: Claude in Chrome, which only Claude apps can drive, and other extensions that
need an account or have no stable MCP interface.

## No personal information

- Every task runs on a local site in `bench/site/`, served on 127.0.0.1 by `bench/server.mjs`.
  All names, addresses, orders and messages on it are made up (for example "Sam Tester, 1 Test Lane").
- Brisktab, DevTools MCP and Playwright run in Chrome for Testing with a new, empty profile that is deleted
  afterwards. Nothing touches your own Chrome profile, cookies or history.
- Antigravity's built-in browser uses Antigravity's own browser. The prompts only point it at the local site.
- Results store timings, sizes, pass/fail and tool names. They store no screenshots or page contents, except
  the agent's final answer to the question tasks, which is about the fake site.

## Two levels

### 1. Tool level (`tool-bench.mjs`): raw speed and correctness, no model

A small MCP client calls each tool's MCP server over stdio, the same way an agent does. It runs the same 14
operations on `site/micro.html` and `site/big.html`: navigate, navigate and then read, read the page, read a
2,000-row page (default output, and every row), click (by
reference, by text, and a click that sends a request), type into an input and into an editor
that ignores scripted input, fill and submit a form, screenshot, run JavaScript, and HTML5
drag and drop.

- Each operation uses the tool's own natural API, the call an agent would make.
  When a tool needs two calls (for example DevTools MCP: click, then type), both are timed and the
  call count is reported.
- Before each repetition the page is reloaded, so every repetition starts from the same state.
- **Each timed call comes 1 s after the previous call** (`--think-ms`, the same for every tool). A real agent
  can't call faster than one model turn, which took several seconds in the agent-level runs. Tools that finish
  work in the background between calls, as Brisktab does after a navigation, get credit for that here.
  "Navigate, then read the page" times both calls with no pause between them, so the cost of that
  background work is still shown.
- **Every repetition is verified.** The page records what really happened (clicks counted, the value typed,
  the form submitted, the drop). The harness reads it over a separate DevTools connection, not
  through the tool under test, so a fast call that did nothing counts as a failure.
- One warm-up repetition is discarded, then 15 are timed. Median, p90, min and max are kept.
- Response size is the bytes each call returns to the agent. Every byte becomes model context,
  so it costs tokens and time.

### 2. Agent level (`agent-bench.mjs`): a real agent doing real tasks

The Antigravity CLI (`agy -p`) runs 12 tasks, 3 times each, once per tool.

- **Same setup for every tool.** The model (`gemini-4-neon-medium`) and the prompt are identical. The
  prompt starts "Use the browser for this task, not the terminal."
- **Each tool is added the same way**, as an MCP server with `agy mcp add`, so each competes on its own tools
  and tool descriptions. The installed Brisktab plugin is switched off for all runs. Its extra
  rules and skill aren't used, and loading it was unreliable in this mode.
  Both changes are undone afterwards, also on failure.
- **Only that tool's browser actions are allowed**, plus opening pages on 127.0.0.1. The agent can't fall back
  to the terminal, to fetching the page without the browser, or to another site.
- **Each run starts cold.** It uses a new embedded agy server (`--no-server`), which starts the tool's MCP server
  afresh.
- **Rounds are interleaved.** Every tool does round 1 before any tool does round 2, so a slow hour
  for the model service doesn't land on one tool.
- **Service stalls are retried, not counted.** If no event arrives for 2 minutes while no tool call is running,
  the model request has hung. That happened often on the day of the run. The attempt is
  then retried, up to 3 times, and where each stalled attempt stopped is recorded, so it's visible if stalls favour one tool.
  A tool call that hangs is not retried: it counts against the tool.
- **Runs where agy started without the tool are retried too, and counted.** Sometimes agy began the turn before the
  tool's MCP server was in the agent's prompt. The agent then answered that it had no browser, with a first
  prompt of about 7k tokens instead of about 13k. Such runs are retried, and RESULTS.md shows how often
  it happened per tool, so it's visible if one tool's server is to blame. (Brisktab's server starts fastest of
  the three, about 55 ms against 180–240 ms, so slow startup isn't the cause.)

| Task | Kind | What makes it hard |
|---|---|---|
| Pricing | common | The answer only appears after switching a toggle from annual to monthly |
| Docs | common | Navigate a small docs site to the right page and read a table |
| Search | common | Results arrive 400 ms after submitting; count them |
| Contact form | common | Text fields, a select and a checkbox, then submit |
| Settings | common | A switch, a custom listbox (not a `<select>`) and radio buttons |
| Orders | common | Sum one status across a 40-row table |
| Shop checkout | complex | Two products, a size, quantities, a coupon, a shipping form across 4 pages |
| Chat | complex | An editor that only accepts real keyboard input; message the right person exactly once |
| Feed | complex | Infinite scroll; the post loads only after scrolling 3 batches |
| Widgets | complex | Checkbox and button inside a shadow root inside an iframe |
| Board | complex | HTML5 drag and drop between kanban columns |
| Debug | complex | Find the console error and the failed request behind a broken button |

A run passes only if the outcome is right:

- For action tasks, the page must report the exact result (the order lines, coupon and address; one message to
  Grace with the exact text; the card in Done).
- For question tasks, the final answer must contain the right value.

`selftest.mjs` proves every task can be solved and that each grader rejects a run that does nothing. It solves
all 12 tasks with plain Playwright scripts, independent of all four tools.

Per run, the harness records:

- pass/fail
- wall time
- number of browser actions and how many failed
- time spent inside browser tools
- tokens
- any non-browser tools the agent tried

## Known behaviour that shows up in the numbers

- **Playwright MCP waits after every action.** It waits 500 ms, then for any requests the action started, up
  to a 5 s cap, then another 500 ms (`waitForCompletion` in `playwright-core`). In extension mode, the
  request-finished signal didn't arrive in this setup: a click that sends a request took ~6 s every time,
  although the server answered in 50 ms.
- **Chrome DevTools MCP also waits after input.** It waits up to 100 ms for a navigation to start, then
  until the DOM has been unchanged for 100 ms (up to 3 s) (`utils/WaitForHelper.js`). That puts most of its
  actions at ~250 ms.
- **Brisktab returns compact snapshots.** `read_page` lists interactive elements only by default and stops at
  a token budget (3,500 by default), saying how many elements it left out. The other tools return the
  full accessibility tree, which on the 2,000-row page is 375–700 KB.
  - Reading the whole large page needs `extract_text` with a higher `max_chars`. That is what the
    "Read every row" operation uses.
  - `read_page` also stops at 1,600 elements however high `max_tokens` is set, and says so in its output.
    This benchmark found that it used to stop silently; that is fixed.
- **Brisktab's navigate returns at page load, and finishes waiting for the page to settle before the next call.**
  The settle waits until the DOM has been unchanged for 60 ms and no requests are pending, so the next call sees
  content that rendered after load. Time that passed between the calls counts toward it, so after a model
  turn there is usually nothing left to wait for. Called immediately, the read pays it: see "Navigate, then read
  the page".
- **Brisktab's screenshots use Chrome's extension screenshot API** (`chrome.tabs.captureVisibleTab`, in
  `extension/background/media.js`), while the others call DevTools' `Page.captureScreenshot`. Chrome allows 2 of
  these captures per second; a third waits for the next second. Brisktab scales the image to CSS pixels so that
  image coordinates are click coordinates. That costs ~13 ms on a 2× display and halves the bytes.

## Limits of this benchmark

- One machine (see RESULTS.md), macOS, Chrome for Testing headed at 1280×800. Absolute times will differ
  elsewhere; the ratios are what matter.
- Local pages load in milliseconds. On real sites, network time is the same for every tool and
  narrows the gaps.
- Agent results depend on the model. Three runs per task show the trend, but they aren't enough to separate
  tools that are within a few percent of each other.
- Antigravity's built-in browser tools aren't an MCP server, so they appear only in the agent-level table.
- The tasks were written by the Brisktab author. They're published here, with the graders and the
  self-test, so anyone can check them or add tasks where Brisktab does badly.

## Running it

```bash
# competitors are not dependencies of this repo; install them anywhere and point to them
export BENCH_DEVTOOLS_MCP=/path/to/chrome-devtools-mcp/build/src/bin/chrome-devtools-mcp.js
export BENCH_PLAYWRIGHT_MCP=/path/to/@playwright/mcp/cli.js
export BENCH_PLAYWRIGHT_EXT=/path/to/unpacked/playwright-mcp-extension   # must keep its store key/ID
export BENCH_PLAYWRIGHT_LIB=/path/to/node_modules/playwright              # for the self-test only

node bench/selftest.mjs                     # every task solvable, every grader strict
node bench/tool-bench.mjs --reps 15         # → bench/results/tool-bench.json
node bench/agent-bench.mjs --reps 3         # → bench/results/agent-runs.jsonl (resumable)
node bench/report.mjs                       # → bench/RESULTS.md
```

Chrome for Testing is found the same way as for `npm run test:browser`: from the Playwright browser cache
(`npx playwright install chromium`), or from `BRISKTAB_CHROME_BIN`. Agent runs use your Antigravity quota.

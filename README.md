# Brisktab

**Website and full docs: https://tjindl.github.io/brisktab/** · **[Add to Chrome](https://chromewebstore.google.com/detail/brisktab/pjcegiponnjfmkbfiapcjhjahecbpdpm)**

**[Benchmarks](#benchmarks):** fastest of the three ways to give an agent Chrome on 9 of 12 operations, 5.2× faster than Chrome DevTools MCP and 4.0× faster than Playwright MCP on average.

<a href="https://tjindl.github.io/brisktab/#video"><img src="site/assets/brisktab-video.jpg" width="720" alt="Watch the 41-second video: in the 6 seconds Playwright MCP takes for one click on Save, Brisktab's median time fits 47 times"></a>

**[Watch the 41-second video](https://tjindl.github.io/brisktab/#video)**

A fast, zero-dependency **Chrome Manifest V3 Extension + Local MCP Bridge** that lets AI agents drive your real Chrome. It works with any MCP client and ships a ready-made plugin for **Google Antigravity**. Inspired by how *Claude in Chrome* works and engineered to fix its biggest real-world bottlenecks (round-trip latency, token bloat, MV3 handshake drops, Chrome restart friction, and rigid permissions).

---

## Architecture

```text
┌─────────────────────────────┐
│  AI agent (any MCP client)  │  (1 or more concurrent sessions)
└──────────────┬──────────────┘
               │ MCP JSON-RPC 2.0 (stdio, <30ms cold start)
               ▼
┌─────────────────────────────┐
│      brisktab-mcp.mjs       │  Auto-spawns shared local daemon
└──────────────┬──────────────┘
               │ Local IPC (Unix socket / Named Pipe, multi-session mux)
               ▼
┌──────────────────────────────────────────────────────────────┐
│                     bridge-daemon.mjs                        │
│  • Token-authenticated loopback WebSocket (ws://127.0.0.1)   │
│  • Native Messaging relay (com.brisktab.bridge)              │
│  • MV3 wake-up request queue + health endpoint (/health)     │
└──────────────┬─────────────────────────────┬─────────────────┘
               │ Instant WS (zero restart)   │ Native Messaging
               └──────────────┬──────────────┘
                              ▼
┌──────────────────────────────────────────────────────────────┐
│           Chrome MV3 Extension (Service Worker)              │
│  • Lazy on-demand injection (0 overhead on normal browsing)  │
│  • Shadow DOM + same-origin iframe semantic DOM engine       │
│  • Incremental Snapshot Diffing (+/~/-) & Token Telemetry    │
│  • Turbo batch_actions runner & parallel read_tabs_batch     │
│  • Lightweight MAIN-world console/fetch monitor (no infobar) │
│  • Lazy on-demand CDP (chrome.debugger) for trusted input    │
│  • Side Panel Command Center + Kill Switch + Playwright Exp. │
└──────────────────────────────────────────────────────────────┘
```

---

## Key Improvements Over Claude in Chrome

| Capability | Claude in Chrome | Brisktab |
|---|---|---|
| **Multi-step forms/flows** | 1 tool call per click/type (slow round-trips) | **`batch_actions`**: up to 25 steps + auto DOM settle + diff snapshot in **1 LLM turn** (5–10× faster) |
| **Token efficiency** | Re-sends full accessibility tree each turn | **Incremental Snapshot Diffing (`diff: true`)** + `interactive` mode cuts tokens by **60–95%** |
| **Setup & connection** | Native Messaging only (requires Chrome restart) | **Dual-Transport**: Instant loopback WebSocket (zero Chrome restart) + Native Messaging fallback |
| **MV3 stability** | Occasional silent handshake drops | `chrome.alarms` keepalive + exponential backoff + daemon-side transient request queueing |
| **Normal browsing speed** | Persistent hooks / debugger overhead | **Zero global content scripts** — injected lazily only on agent-touched tabs |
| **Console & Network capture** | Often triggers Chrome's yellow debugger infobar | **Lightweight MAIN-world ring buffer** (zero infobar) + CDP only when needed: `trusted: true`, `cdp_command`, `execute_js` on pages whose CSP blocks it, screenshots of a hidden window |
| **Visual targeting** | Raw screenshots without element coordinates | **Set-of-Marks (`screenshot({ annotate: true })`)** numbered badges (`e1`, `e2`...) + compact legend + JPEG compression (~70% smaller) |
| **Shadow DOM & Iframes** | Often misses nested components | **Pierces open Shadow DOM & same-origin iframes** seamlessly |
| **Multi-tab workflows** | Sequential tab reads | **`read_tabs_batch`** reads multiple tabs **in parallel** + per-session isolated Chrome Tab Groups |
| **Permissions & Safety** | Rigid repeated prompts | **3 Live Modes** (`Autopilot`, `Balanced`, `Strict`), domain allow/block globs, password, one-time-code and card masking, live Side Panel approvals, and **`Alt+Shift+P` Kill Switch** |
| **Recording** | GIF recording | GIF recording with click markers, saved straight to disk, plus a one-click Playwright test export |

---

## Quick Start

You need Node.js 18 or newer and a Chromium browser (Chrome, Edge, Brave, Arc or Vivaldi).

1. **Add the extension** from the [Chrome Web Store](https://chromewebstore.google.com/detail/brisktab/pjcegiponnjfmkbfiapcjhjahecbpdpm).
2. **Run setup:**
   ```bash
   npx brisktab setup
   ```
   It installs the bridge in `~/.brisktab`, registers native messaging so the extension connects by itself (no token, no Chrome restart), and asks which AI apps it found can use Chrome: Antigravity (as a plugin with agent rules and the `chrome-autopilot` skill), Claude Code, Cursor, Claude Desktop, Windsurf and Gemini CLI. Then it waits until the extension connects.
3. **Ask your agent:** "List my open Chrome tabs." If the app was open during setup, restart it first; Cursor picks Brisktab up by itself.

`npx brisktab agents` changes which apps have access (run it again after installing a new one); `npx brisktab config` prints the MCP entry for any other app; `--agents antigravity,cursor` (or `all`, `none`) answers without asking; `npx brisktab doctor` checks everything; `npx brisktab@latest setup` updates the bridge (the extension updates itself); `npx brisktab uninstall` removes everything setup added. On Windows, native messaging isn't set up automatically yet: paste the token setup prints into the extension's popup.

**Working on Brisktab itself:** clone the repo, remove the store version, load `extension/` with **Load unpacked** on `chrome://extensions` (Developer mode on), then run `npm run setup -- --extension-id <ID from its card>`. A clone runs in place instead of being copied to `~/.brisktab`.

---

## Available MCP Tools (31)

- **Tabs, windows & browsers**: `tabs_list`, `tab_create`, `tab_close`, `tab_focus`, `resize_window`, `list_browsers`, `select_browser`
- **Navigation & waiting**: `navigate` (URL, `back`, `forward`, `reload`), `wait_for` (selector, text, URL, idle, or `ms`)
- **Perception**: `read_page` (`interactive`/`compact`/`full`, `diff: true`, scoped by `selector` or `ref`), `read_tabs_batch`, `extract_text`, `find_elements`, `screenshot` (CSS-pixel coordinates, Set-of-Marks `annotate`, `region` zoom)
- **Interaction**: `click` (single/double/triple, hover, right-click), `type_text`, `press_key` (`repeat`), `scroll` (page, container, or the container under x/y), `select_option`, `drag`, `upload_file` (local paths or a screenshot, into file inputs or drop zones), `handle_dialog` (answer the page's next alert, confirm or prompt), `batch_actions` (up to 25 steps)
- **Browser data**: `history_search` (the user approves every search), `bookmarks_search`, `downloads` (list, or wait for a download and get its file path). Each needs an optional Chrome permission the user grants with one click the first time; turn them off again in the side panel under Browser data.
- **Recording**: `record_gif` (frames captured after each action, clicks marked, saved to disk)
- **Debugging**: `execute_js`, `inspect_console`, `inspect_network`, `cdp_command`

Every element-targeting tool (and every `batch_actions` step) accepts `target_text`, a visible label, placeholder or name, so a known flow needs no `read_page`/`find_elements` turn first. `trusted: true` uses real input through `chrome.debugger` for rich editors (WhatsApp, Slack, Notion); it can be set once for a whole batch, and the debugger detaches by itself 4 s after the last trusted action, clearing Chrome's debugging bar.

When an approval is waiting and no side panel is open, a system notification shows it, with Allow and Deny buttons. Screenshots of a background tab show it only for the capture, then switch back to the tab the user had open.

Every action settles before returning: it waits until the DOM has been quiet for 50 ms and any fetch/XHR the action started has finished (capped at 2 s), so the next read sees the result without blind sleeps. `navigate` and `tab_create` return as soon as the page has loaded and settle it before the next action on that tab instead, counting the time in between, so the agent's thinking time usually covers it.

## Benchmarks

The same browser operations through Brisktab, Chrome DevTools MCP and Playwright MCP (with its browser extension), each call checked against what the page itself recorded. Brisktab is the fastest of the three on 9 of 12 operations: **5.2× faster than Chrome DevTools MCP and 4.0× faster than Playwright MCP** on average (geometric mean). It also sends 3.3× less text for a 2,000-row page. It is slower at screenshots (54 ms against 31–35 ms) and at reading a page the instant it opens.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/assets/benchmark-dark.svg">
  <img alt="Median time per operation and text returned to the agent, for Brisktab, Chrome DevTools MCP and Playwright MCP. Brisktab is fastest on 9 of 12 operations." src="site/assets/benchmark-light.svg">
</picture>

Full results, method and caveats: **https://tjindl.github.io/brisktab/benchmarks.html**. The harness, test pages and raw data are in [`bench/`](bench/README.md); run it with `node bench/tool-bench.mjs --reps 15`.

## Development & Tests

Zero external dependencies — runs natively on Node.js 18+ (tested on Node 24):
```bash
npm test               # unit tests
npm run test:browser   # every tool end-to-end in a real Chromium with the extension loaded
npm run bench          # latency benchmark
```

The website lives in `site/`; `npm run site` builds it into `_site/`, and `.github/workflows/pages.yml` publishes it to GitHub Pages on every push to `main` that touches it. `npm run store-assets` regenerates the Chrome Web Store screenshots in `store/`.

To release, run `npm run package:extension`. It builds the Chrome Web Store upload at `dist/brisktab-extension-<version>.zip` and fails if the extension and npm versions disagree. Store listing text and permission justifications are in [STORE_LISTING.md](STORE_LISTING.md), and the privacy policy is in [PRIVACY.md](PRIVACY.md).
The browser tests need a Chromium build that honors `--load-extension` (branded Chrome 137+ does not). They use the newest Playwright "Chrome for Testing" install (`npx playwright install chromium`) or `$BRISKTAB_CHROME_BIN`, and skip if neither exists.

## Support

Brisktab is free and open source. If it saves you time, you can support its development on [Patreon](https://www.patreon.com/Brisktab), on [Buy Me a Coffee](https://www.buymeacoffee.com/brisktab), or with the Sponsor button at the top of this repository.

## License

Brisktab is licensed under the [Apache License 2.0](LICENSE). Copyright © 2026 Tushar Jindal. See [NOTICE](NOTICE).

The name "Brisktab" and its logo are not covered by that license. See [TRADEMARKS.md](TRADEMARKS.md). To contribute, read [CONTRIBUTING.md](CONTRIBUTING.md).

Brisktab is an independent project. It is not affiliated with, endorsed by, or sponsored by Google or Anthropic. Google Antigravity and Chrome are trademarks of Google LLC. Claude is a trademark of Anthropic, PBC.

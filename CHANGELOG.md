# Changelog

## Unreleased

### Fixes
- **"Ask every time" now asks before opening a new tab at an address.** `navigate` asked, but `tab_create` with the same address went ahead, because it was treated as tab management. An address can carry data to the site it opens, so both now ask. Opening a blank tab still doesn't.

## 1.7.2

### Fixes
- **Web Store updates install while Chrome is open.** Chrome installs an update only once an extension stops running, and Brisktab keeps running to hold its connection, so an update waited for Chrome to restart: you could stay on the version you first installed. Brisktab now restarts into a waiting update as soon as no agent call, approval or GIF recording would be cut off. An extension on 1.7.1 or older needs one more Chrome restart (or **Update** on `chrome://extensions`, with Developer mode on) to get this version.
- **Updating the bridge no longer leaves your agents without Chrome.** A bridge waited for its connections to end before it exited, and Chrome's never does, so after `npx brisktab setup` the old bridge kept Chrome while agents reached the new one, which had none. A bridge now ends its connections when it stops, and setup ends an older bridge that doesn't stop within 2 seconds. `npx brisktab uninstall` stops it the same way.
- **After an update, setup waits for Chrome to reconnect**, instead of telling you to add the extension you already have.
- **`npx brisktab doctor` says when the extension and Brisktab are on different versions**, and how to update the one that's behind.
- **A home folder with a long path no longer stops the bridge from starting.** A socket's path has a size limit (104 bytes on macOS, 108 on Linux), and under a home folder that deep the bridge couldn't listen. It now listens in a folder of yours in `/tmp` that no one else can open. Other paths are unchanged.

## 1.7.1

### Fixes
- **A screenshot of a covered or minimized Chrome window shows the page as it is now.** For a window you can't see, Chrome hands back the last picture it drew, without an error, so an agent could see the page as it was before its last actions and think they hadn't worked. Brisktab now has Chrome draw a new picture through DevTools for such a page; Chrome shows its "started debugging this browser" bar until Brisktab lets go a few seconds later.

## 1.7.0

### Per-app access
- **Turn one AI app off in the side panel.** Settings has an AI apps list with a switch for each app that has used Brisktab. A turned-off app's actions are refused with a message telling it to stop and tell you. The status line names the connected apps ("Connected to Claude Code"). Apps report their own names (MCP `clientInfo`), so this keeps your apps apart; it is not a lock against other programs.

### Page dialogs
- **Alerts, confirms and prompts no longer freeze the tab.** A dialog opened by an agent action used to stop the page: the action failed after 10 s, and every call after it waited out the full 45 s. Brisktab now answers dialogs its own actions open, as they open: OK for an alert, Cancel for confirm and prompt (Cancel changes nothing), and the action's result says what the page asked. **`handle_dialog`** (new tool) chooses the answer for the next dialog, for example OK, or a prompt's text.
- **Your own dialogs are left to you.** A dialog from your own browsing shows as usual; while it's open, the agent's calls on that tab fail at once with what the page asked, and ask the agent to have you answer it.

### Privacy and blocked sites
- **Sites you block stay closed however the agent tries.** Block rules were checked only against the page a tab was on, so an agent could open a blocked site with `tab_create`, `navigate` to it, or reach it inside `batch_actions`, whose steps then acted on it and returned its text. Now a call that would open a blocked site is refused; a batch stops at a step on a blocked page (after a link or a redirect) and shows nothing of it; a redirect onto one returns no title; and `read_tabs_batch` refuses blocked tabs one by one, instead of judging all of them by the active tab. `tabs_list` and `tab_focus` show a blocked tab's URL but not its title.
- **One-time codes and card details are masked like passwords.** Fields sites mark as one-time codes or card number, security code or expiry read as `••••••` when filled. Text typed into any of these, or into a password field, is masked in the side panel's activity log and its Playwright export too.

### Errors reach the agent
- **Chrome's own errors are explained.** "No tab with id", "Frame with ID 0 is showing error page", DevTools or another extension holding the debugger, a page that navigated mid-action, Chrome's own pages and the Web Store, and `file://` pages without "Allow access to file URLs" each say what happened and what to do. The built-in `chrome://` rules no longer claim you blocked those pages.
- **`execute_js`** errors show the page's error without Brisktab's wrapper in the stack, and a syntax error says the code didn't run. Code that ran but returned something that can't be sent (`window`, a function) is a result with a note instead of a failure the agent might repeat.
- **Chrome disconnecting mid-action** fails the action at once with what happened, instead of after the 45 s timeout. Quitting Chrome is noticed right away too: a socket closed cleanly used to look connected until the heartbeat noticed, up to 65 s later.
- **Pages that fail to load** are errors that say why (`net::ERR_NAME_NOT_RESOLVED`: the address doesn't exist, or there's no internet). Before, `navigate` reported success with Chrome's error page. `tab_create` reports `loadError`; a stopped or slow load comes back with a note.
- **Wrong arguments** are caught before anything runs: a missing or misspelled argument, a wrong type, an unknown option or a list of the wrong length (`screenshot`'s `region` needs 4 numbers; `batch_actions` takes up to 25 steps) gets one message naming each problem. Clear cases are converted instead ("5" for a number, "LOAD" for "load").
- **A page that stops responding** is reported after one wait, with what may cause it (a dialog such as an alert), instead of being retried for a second timeout.
- **A moment's drop is told apart from a closed Chrome.** When Chrome restarts Brisktab's background worker, the extension comes back within 30 s by itself; calls in that gap now tell the agent to retry in a few seconds rather than to ask you to open Chrome.
- **A tool the extension is too old for says so.** The Chrome Web Store reviews each extension version, so the extension can lag `npx brisktab`. A newer tool such as `handle_dialog` used to fail as "Unknown tool"; now the agent hears that the extension needs updating, which version Chrome has, and how to update it.
- **With Chrome closed, calls fail in about a second** instead of 6. The bridge still waits up to 6 s when Chrome may be about to reconnect: just after the bridge starts, and for a minute after Chrome drops.
- **A bridge that won't start** says why (for example, another program on port 19229), to the agent, in the extension and in `doctor`, from `~/.brisktab/bridge.log`.
- **Refusals tell the agent what to do:** paused, blocked site, denied or unanswered approval, turned-off app.

### Fixes
- **The bridge starts on Windows, and from a home folder with a space in its name.** It exited at once without a word when its path held a space, a symlink or backslashes, so every tool call failed with "Brisktab's bridge didn't start within 5 seconds".
- **Non-English text is no longer corrupted in large results and arguments.** The bridge, the MCP server and Chrome's native host decoded each chunk of a socket on its own, so a character split between two chunks became two `�`: 264 of them in a 480,000-character result of accented, Chinese and Japanese text, and 175 in long typed or scripted text.
- **`execute_js` works on sites whose Content-Security-Policy forbids `eval`** (GitHub, Google, many banks and web apps), by running the code through Chrome's debugger there. Before, it failed with a CSP error.
- **Updating Node.js no longer breaks Brisktab.** Setup recorded the path of the Node it ran with, which for nvm includes the version, so after an update every app's Brisktab failed without a word. Apps and Chrome now run launchers in `~/.brisktab` that find Node 18 or newer again (PATH, Homebrew, Volta, fnm, nvm), and say so if there's none. `doctor` notices a moved Node.
- **Two bridges starting at once** (an app and Chrome at the same moment) could leave one running that no app could reach. The bridge's port is now its start lock.
- **The bridge answers only to `127.0.0.1`, `localhost` and `[::1]`,** so a web page can't read its status through DNS rebinding.
- **The MCP server follows the protocol more closely:** it answers JSON-RPC batches, picks a protocol version it supports, uses the display name apps send (`clientInfo.title`), exits when its app closes, answers a line that isn't a request object (it was ignored, which could hang a client), and logs unexpected errors instead of crashing. If Brisktab was removed, tool calls say so.
- **Uploads over 1 MB work with native messaging.** Chrome caps a message from a native host at 1 MB, so big uploads were dropped and timed out after 45 s; the bridge now sends them in parts. An extension too old to join them gets a clear error.
- **The native host no longer floods the computer with bridge starts.** When the bridge couldn't start, each failed attempt scheduled two more: about 400 starts in 8 seconds. It now retries with backoff, and exits with a message if Brisktab's files were removed.
- The extension shows "Reconnecting" while the native host reconnects to a restarted bridge, instead of looking connected.

### Setup
- **Choose which AI apps can use Chrome.** Setup lists the apps it found and you pick any of them (arrow keys, space, Enter); nothing is selected until you choose it. Before, one yes gave every app access.
- **`npx brisktab agents`** changes that choice later, for example after installing a new AI app: it adds Brisktab to apps you select and removes it from apps you unselect. `--agents antigravity,cursor` (or `all`, `none`) does the same without asking.
- **`npx brisktab config`** prints the MCP entry for an app setup doesn't know.
- **`npx brisktab doctor`** ends with each problem it found and how to fix it, and shows why the bridge last failed to start.
- **Updating brings every app's entry up to date.** Run without a terminal (by an agent, say), `npx brisktab setup` kept the apps' 1.6.0 entries, which name a fixed Node path, so the Node.js fix above didn't reach them. It now keeps who has access and refreshes their entries (`--no-agents` still leaves apps alone). `doctor` flags an app whose entry names a Node that's gone.
- **A damaged `~/.brisktab/bridge.json` is repaired.** A port that isn't a number from 1 to 65535 made the bridge listen on a file named after it, where Chrome can't reach it, and a short or non-text token was used as is. Both are now replaced.
- **No restart for Cursor.** An open Cursor loads Brisktab by itself within seconds of setup (and drops it when access is removed), so setup no longer tells you to restart it. Other apps are told to restart only "if it's open": an app that wasn't running loads Brisktab when it starts.
- **`npx brisktab --help`** lists the commands and options (it was an "Unknown option" error), and `--version` prints the version.
- **Setup stops on a Node.js older than 18** with the version it found and where to get a current one. Before, it showed every step as done, and apps then couldn't start Brisktab.
- **Settings files are never mangled.** An app's settings whose `mcpServers` isn't a set of named servers is left alone with a reason (it was turned into numbered keys), and a file setup can't write says so plainly instead of `EACCES`.
- **Simpler output.** One line per step, then setup waits for the extension and shows when it connects, and ends with the one thing left to do, naming the apps to restart. Colour only in a terminal, and none with `NO_COLOR`.

## 1.6.0

### Setup in one command
- **`npx brisktab setup`** replaces cloning the repo. It installs the bridge in `~/.brisktab` (out of npm's cache, which npm may clear), registers native messaging for the Chrome Web Store extension in every Chromium browser it finds, and adds Brisktab to the agents it finds once you say yes: Antigravity, Claude Code, Cursor, Claude Desktop, Windsurf and Gemini CLI. It changes only Brisktab's own entry in their settings and leaves a file it can't parse alone.
- **No token to paste.** The store extension connects by itself within seconds of setup, without restarting Chrome: in a real Chromium it connected 1.5 s after setup ran (`tests/browser/native.e2e.mjs`). On Windows, connect with the token as before.
- **`npx brisktab doctor`** shows the bridge's version, native messaging and which agents have Brisktab. **`npx brisktab uninstall`** removes everything setup added.
- **Updating** is `npx brisktab@latest setup`. It stops a bridge still running the old version, so the new one is used; before, an old bridge kept running until it was killed by hand.
- The popup and side panel now point new users at `npx brisktab setup`, and say so instead of showing Chrome's "native messaging host not found" error.

### Fixed
- **Native messaging failed when Chrome was opened from the Dock.** The host was started through `#!/usr/bin/env node`, and Chrome started from the Dock has only the system PATH, without Homebrew's or nvm's Node, so the host never started. Setup now registers a small wrapper that names Node by absolute path.
- Unknown setup options are reported instead of silently ignored.

## 1.5.0

### Faster
- **Navigate returns once the page has loaded** (89 → 17 ms, `npm run bench`). The page is still settled before the agent's next action on it, counting the time the agent spent thinking, so in practice that wait is gone too: navigate, one second, then `read_page` went from ~105 to ~38 ms. An action sent straight after navigate waits as before.
- **Screenshots are paced by Chrome's real capture quota** (2 per 1-second window) instead of a fixed 510 ms gap, so a second screenshot soon after another no longer waits: ~220 → ~10–50 ms when taken 300 ms apart. More than two a second still wait for the next window; that limit is Chrome's.

### Fixed
- **Covered, minimized or locked windows.** Chrome treats such a page as hidden: it runs the page's timers about once a second and stops drawing it. Actions there took 0.6–3 s to settle, because the settle timed itself with the page's timers; the service worker now keeps time for a hidden page (click: ~2 s → ~0.45 s in a minimized window). Trusted input hung there and typed nothing; it now works, with focus emulation on while the debugger is attached, as Playwright and DevTools MCP do. A screenshot Chrome can't take from the window now comes from DevTools instead, and when there is no frame at all (a page loaded in a minimized window) it fails in 5 s, saying why, instead of hanging.
- **Reads after navigate wait for content the page fetches after load**, which is how most apps load their data. Before, the next read could see "Loading…".
- `read_page` stops at 1,600 elements on huge pages and now says so, with how to narrow the read. Before, it stopped silently, even with a large `max_tokens`.
- The MCP server reports its release version to clients instead of the bridge protocol version (1.0.0).

## 1.4.0 (first public release)

The first release under the Brisktab name.

### Added
- **Text targeting.** Every action, and every `batch_actions` step, accepts `target_text` (a visible label, placeholder or name) instead of a ref, so a known flow needs no lookup turn. Results report what matched and flag equal matches.
- **Real input for rich editors.** `trusted: true` works on a whole batch, types newlines as Shift+Enter, clears fields properly, and sends real key codes. The debugger detaches by itself 4 seconds after the last trusted action.
- **Browser data tools.** `history_search` (approved per search, in every mode), `bookmarks_search`, and `downloads` (list, or wait for a download and get its file path). Each uses an optional permission granted on first use, and can be turned off under Settings → Browser data.
- **New tools:** `drag`, `upload_file`, `record_gif`, `list_browsers`, `select_browser`. Screenshot `region` zoom, triple-click, key `repeat`, `wait_for` `ms`, scrolling the container under a point, and `read_page` scoped to a `ref`.
- **Approval notifications** when the side panel is closed, with Allow and Deny buttons.
- A redesigned side panel and popup, a website with full docs, and Chrome Web Store assets.

### Faster
- Actions return as soon as the page settles instead of after fixed sleeps: click 137 → 56 ms, screenshot 82 → 22 ms, navigate 170 → 96 ms (medians, `npm run bench`).

### Fixed
- Trusted input in a background tab hung and then failed with "Detached while handling command". The tab is now shown for the action and the user's tab is given back afterwards.
- `downloads` wait missed a download that had already started.
- Page errors reached the agent as a generic failure instead of the real message.
- Navigating back failed on pages the agent opened.
- `localhost:3000` without a scheme failed to open.
- Submitting a form hung for 10 seconds.
- The bridge crashed when Chrome dropped a connection.
- Back-to-back screenshots hit Chrome's capture limit.
- Page fetches were delayed until their whole response body arrived, which broke streaming.
- A wrong token was reported as "bridge offline".
- Screenshots of a background tab left it in front.

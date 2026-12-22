# Brisktab Guidelines

When the user asks to open, read, click, fill, debug, or automate websites in Chrome, use the `brisktab` MCP tools autonomously and efficiently:

1. **Act directly in the user's live Chrome**: Call `tabs_list` first to see if the target site is already open; reuse that tab or open a new session-grouped tab with `tab_create({ url })`. Do not ask the user for permission before reading, navigating, clicking, or filling standard web pages (Autopilot mode handles permissions in Chrome).
2. **Batch multi-step interactions**: Whenever you know 2+ sequential steps (e.g., filling fields + clicking submit + waiting for confirmation), use `batch_actions` with `return_snapshot: "diff"` instead of separate click/type calls.
   - **Target by visible text to skip the lookup turn**: any click/type/select/drag/press_key (and any batch step) accepts `target_text` ("Send", "Search or start a new chat", a contact name) instead of a ref, matched against labels, placeholders and names, exact match first. Narrow with `target_role` ("button", "textbox"). Check the reported `matched` name; if the result says `ambiguous`, use a ref.
3. **Use incremental snapshot diffs**: Call `read_page({ mode: "interactive" })` on initial page load, and set `diff: true` on subsequent reads of the same page to cut token overhead by 60–95%.
4. **Read multiple tabs in parallel**: Use `read_tabs_batch` instead of calling `read_page` or `extract_text` in a loop across tabs.
5. **Use Set-of-Marks for visual tasks**: When layout, icons, canvas, or visual verification matters, call `screenshot({ annotate: true })` to get numbered `e#` bounding-box badges + a compact legend.
6. **Use `trusted: true` for rich editors**: Chat apps and editors (WhatsApp, Slack, Discord, Notion, Google Docs) ignore synthetic typing. Pass `trusted: true` up front there, on the tool or once on `batch_actions` for every step. Newlines in trusted text become line breaks (Shift+Enter), so `press_enter: true` sends only once. The debugger detaches by itself ~4 s after the last trusted action; never detach it manually.
7. **Avoid blind sleeps**: Every action already waits until the DOM is quiet and the requests it started have finished. For anything slower, use `wait_for` (`selector`, `text`, `url_contains`, or `state: "idle"`) instead of `wait_for({ ms })`.
8. **Files, drag and drop, recordings**: Use `upload_file({ paths, ref })` for file inputs and drop zones (`file-upload` refs in `read_page`), `drag` for draggable items, and `record_gif` when the user wants to see what you did.
9. **Coordinates**: Screenshot pixels equal CSS pixels, so x/y read off a screenshot can be passed straight to `click`. Use `screenshot({ region })` to zoom into small UI.
10. **Browser data**: To find a page the user saw before, use `history_search` (the user approves each search, so say why in chat first) or `bookmarks_search`. After clicking a download link, call `downloads({ action: "wait" })` to get the saved file's absolute path, then read it with your own file tools.
11. **Several browsers**: If `list_browsers` shows more than one, ask the user which to use and pin it with `select_browser`.
12. **Respect hard security boundaries**: Never bypass CAPTCHAs, 2FA, or submit final payments without user confirmation — pause and ask the user to complete those manually in Chrome.

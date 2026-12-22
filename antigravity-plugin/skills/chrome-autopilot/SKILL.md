---
name: chrome-autopilot
description: High-speed live Chrome browser automation and web app debugging workflows using the Brisktab extension.
---

# Chrome Autopilot Skill

Use this workflow when driving the user's live Google Chrome session via the `brisktab` MCP server.

## 1. Fast Orientation
1. Call `tabs_list` to discover open tabs and your dedicated Brisktab session tab group.
2. Open new work in `tab_create({ url })` so your tabs stay cleanly grouped without disturbing the user's personal tabs.

## 2. Turbo Form & Workflow Execution (1 Turn Instead of 10)
1. Call `read_page({ mode: "interactive" })` once to get compact element refs (`e1`, `e2`, ...).
2. Execute the entire interaction sequence in one call with `batch_actions`:
   ```json
   {
     "actions": [
       { "action": "type", "ref": "e3", "text": "hello@example.com" },
       { "action": "select", "ref": "e4", "value": "Pro Plan" },
       { "action": "click", "ref": "e7" },
       { "action": "wait_for", "text": "Saved", "timeout_ms": 8000 }
     ],
     "return_snapshot": "diff"
   }
   ```
3. When the labels are known, skip `read_page` and target by text. A whole chat message in one call:
   ```json
   {
     "trusted": true,
     "actions": [
       { "action": "click", "target_text": "Grace Hopper" },
       { "action": "type", "target_text": "Type a message", "text": "Hi!\nSee you at 5", "press_enter": true }
     ],
     "return_snapshot": "diff"
   }
   ```
   If a step fails with "No element matches text", the error lists similar labels; retry with one of them or fall back to `read_page`.
4. Use `trusted: true` (real input via the debugger, auto-detached when idle) for rich editors and chat apps, canvas, or closed Shadow DOM; synthetic events are faster everywhere else.

## 3. Debugging Local Web Apps (Zero Debugger Infobar)
1. Navigate to `http://localhost:<port>` (auto-trusted in Balanced mode).
2. Trigger the UI flow via `batch_actions`.
3. Inspect runtime errors and failed API calls with `inspect_console({ level: "error" })` and `inspect_network({ failed_only: true })`.
4. Verify responsive layouts using `resize_window({ preset: "mobile" })` + `screenshot({ annotate: true })`.

## 4. Files, Drag and Drop, Recordings
1. File inputs show up in `read_page` as `file-upload` refs: `upload_file({ ref: "e9", paths: ["/abs/path/report.pdf"] })`. A drop zone works the same way with its own ref or selector. To attach what you just saw, pass `screenshot_id` from a `screenshot` result.
2. Kanban cards, sortable lists and sliders: `drag({ from_ref: "e4", to_ref: "e12" })`, or as a `batch_actions` step.
3. To show the user a flow: `record_gif({ action: "start" })`, do the work, then `record_gif({ action: "export", path: "/abs/path/flow.gif" })`. Clicks are marked on the frames.

## 5. Parallel Multi-Tab Research
When comparing 2+ pages or dashboards, call `read_tabs_batch({ tab_ids: [...], format: "text" })` to extract clean Readability Markdown from every tab concurrently in a single turn.

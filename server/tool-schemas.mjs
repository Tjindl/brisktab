/**
 * Concise, high-signal MCP tool definitions for Brisktab.
 * Descriptions are intentionally tight to minimize system-prompt token overhead
 * while guiding the agent toward fast compound workflows (batch_actions, diff snapshots).
 */

// Text targeting, shared by every tool that acts on an element: saves the find_elements turn.
const TARGET_TEXT = {
  target_text: {
    type: 'string',
    description: 'Target by visible text/label/placeholder instead of ref (e.g. "Send", "Search"). Exact match wins; result reports what matched.',
  },
  target_role: { type: 'string', description: 'Narrow target_text by role: button, link, textbox, checkbox, ...' },
};

export const TOOL_SCHEMAS = [
  {
    name: 'history_search',
    description:
      'Search the user\'s browsing history (title and URL text) to find a page they visited. The user approves every search in Chrome; ask in chat first if the reason is not obvious.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Words to match in titles and URLs; empty lists recent visits.' },
        days: { type: 'integer', description: 'How far back to look (default 30).' },
        start_time: { type: 'string', description: 'ISO date; overrides days.' },
        end_time: { type: 'string', description: 'ISO date (default now).' },
        max_results: { type: 'integer', description: 'Default 25, max 200.' },
      },
      required: ['query'],
    },
  },
  {
    name: 'bookmarks_search',
    description: 'Search the user\'s bookmarks by title or URL, with their folder paths. Empty query returns recent bookmarks.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        max_results: { type: 'integer', description: 'Default 50.' },
      },
    },
  },
  {
    name: 'downloads',
    description:
      'List recent downloads, or wait for one to finish and get its absolute file path (e.g. after clicking a "Download invoice" button). wait also finds downloads started up to since_ms before the call.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'wait'], description: 'Default list.' },
        query: { type: 'string', description: 'list: filter by filename or URL text.' },
        max_results: { type: 'integer', description: 'list: default 20.' },
        filename_contains: { type: 'string', description: 'wait: only a file whose name contains this.' },
        url_contains: { type: 'string', description: 'wait: only a download whose URL contains this.' },
        since_ms: { type: 'integer', description: 'wait: also accept downloads started this long before the call (default 15000).' },
        timeout_ms: { type: 'integer', description: 'wait: default 30000, max 120000.' },
      },
    },
  },
  {
    name: 'tabs_list',
    description:
      'List open Chrome tabs (id, title, url, active, groupId) and identify the current Brisktab session tab group. Call this first when starting a browser task.',
    inputSchema: {
      type: 'object',
      properties: {
        session_only: {
          type: 'boolean',
          description: 'If true, only return tabs belonging to this Brisktab session group.',
        },
      },
    },
  },
  {
    name: 'tab_create',
    description:
      'Open a new Chrome tab (optionally navigating to a URL) and automatically place it in this Brisktab session tab group.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'URL to open (default: about:blank).' },
        active: { type: 'boolean', description: 'Focus the new tab (default: true).' },
        wait_for_load: { type: 'boolean', description: 'Wait for page load; the DOM settle runs before the next action on the tab (default: true).' },
      },
    },
  },
  {
    name: 'tab_close',
    description: 'Close one or more tabs by tab ID.',
    inputSchema: {
      type: 'object',
      properties: {
        tab_ids: {
          type: 'array',
          items: { type: 'integer' },
          description: 'Array of Chrome tab IDs to close.',
        },
      },
      required: ['tab_ids'],
    },
  },
  {
    name: 'tab_focus',
    description: 'Switch active focus to a specific Chrome tab and optionally bring its window to front.',
    inputSchema: {
      type: 'object',
      properties: {
        tab_id: { type: 'integer', description: 'Chrome tab ID to focus.' },
        focus_window: { type: 'boolean', description: 'Also focus the Chrome window (default: false).' },
      },
      required: ['tab_id'],
    },
  },
  {
    name: 'navigate',
    description:
      'Navigate a tab to a URL or history direction (back, forward, reload). Returns once the page has loaded; the DOM settle runs before the next action on the tab.',
    inputSchema: {
      type: 'object',
      properties: {
        tab_id: { type: 'integer', description: 'Target tab ID (defaults to active tab).' },
        url: { type: 'string', description: 'Destination URL, or "back", "forward", "reload".' },
        wait_until: {
          type: 'string',
          enum: ['domcontentloaded', 'load', 'settle', 'none'],
          description: 'Wait strategy after navigation (default: "settle": return on load, and settle the DOM and requests before the next action on this tab).',
        },
        timeout_ms: { type: 'integer', description: 'Max wait time in ms (default: 15000).' },
      },
      required: ['url'],
    },
  },
  {
    name: 'read_page',
    description:
      'Extract a fast, token-efficient semantic snapshot of the page (pierces open Shadow DOM & same-origin iframes) with compact element refs (e1, e2...). Set diff=true after actions to return ONLY what changed (60-95% fewer tokens).',
    inputSchema: {
      type: 'object',
      properties: {
        tab_id: { type: 'integer', description: 'Target tab ID (defaults to active tab).' },
        mode: {
          type: 'string',
          enum: ['interactive', 'compact', 'full'],
          description: 'interactive=actionable controls + headings (leanest, default); compact=adds visible text; full=complete semantic tree.',
        },
        diff: {
          type: 'boolean',
          description: 'Return incremental diff (+/~/-) against previous snapshot of this tab (default: false).',
        },
        viewport_only: {
          type: 'boolean',
          description: 'Only include elements near/inside the current viewport (default: false).',
        },
        selector: {
          type: 'string',
          description: 'Optional CSS selector to scope snapshot to a specific container/modal/form.',
        },
        ref: { type: 'string', description: 'Optional element ref to scope the snapshot to that subtree.' },
        max_tokens: {
          type: 'integer',
          description: 'Soft token budget for snapshot output (default: 3500).',
        },
      },
    },
  },
  {
    name: 'read_tabs_batch',
    description:
      'Read multiple Chrome tabs in PARALLEL in a single tool call. Ideal for comparing pages, researching across tabs, or verifying multi-tab state.',
    inputSchema: {
      type: 'object',
      properties: {
        tab_ids: {
          type: 'array',
          items: { type: 'integer' },
          description: 'List of tab IDs to read concurrently.',
        },
        format: {
          type: 'string',
          enum: ['interactive', 'text'],
          description: 'interactive=element snapshot; text=clean readable Markdown (default: "text").',
        },
        max_tokens_per_tab: {
          type: 'integer',
          description: 'Token cap per tab (default: 1500).',
        },
      },
      required: ['tab_ids'],
    },
  },
  {
    name: 'extract_text',
    description:
      'Extract clean, readable Markdown from the main article/content of a page (strips navbars, sidebars, footers, and ads; preserves headings, links, tables, and code).',
    inputSchema: {
      type: 'object',
      properties: {
        tab_id: { type: 'integer', description: 'Target tab ID (defaults to active tab).' },
        selector: { type: 'string', description: 'Optional CSS selector to extract from.' },
        max_chars: { type: 'integer', description: 'Max character output (default: 16000).' },
      },
    },
  },
  {
    name: 'find_elements',
    description:
      'Search the page (including Shadow DOM & iframes) by fuzzy text, role, aria-label, placeholder, or CSS selector. Returns matching e# refs and bounding rects.',
    inputSchema: {
      type: 'object',
      properties: {
        tab_id: { type: 'integer', description: 'Target tab ID (defaults to active tab).' },
        query: { type: 'string', description: 'Text, label, role, or keyword to match.' },
        selector: { type: 'string', description: 'Optional CSS selector filter.' },
        role: { type: 'string', description: 'Optional ARIA/HTML role filter (button, link, textbox, etc.).' },
        limit: { type: 'integer', description: 'Max matches to return (default: 15).' },
      },
    },
  },
  {
    name: 'click',
    description:
      'Click, double-click, right-click, or hover an element by ref (e.g. "e12"), CSS selector, or viewport [x, y]. Auto-scrolls into view. Set trusted=true to dispatch OS-level CDP mouse events.',
    inputSchema: {
      type: 'object',
      properties: {
        tab_id: { type: 'integer', description: 'Target tab ID (defaults to active tab).' },
        ref: { type: 'string', description: 'Element ref from read_page/find_elements (e.g. "e5").' },
        selector: { type: 'string', description: 'CSS selector fallback if ref not provided.' },
        ...TARGET_TEXT,
        x: { type: 'number', description: 'Viewport X coordinate (pixels).' },
        y: { type: 'number', description: 'Viewport Y coordinate (pixels).' },
        button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Mouse button (default: "left").' },
        click_count: { type: 'integer', description: '1=single, 2=double, 3=triple click (selects the text) (default: 1).' },
        hover_only: { type: 'boolean', description: 'Move mouse over element without clicking.' },
        trusted: { type: 'boolean', description: 'Real OS-level mouse input via the debugger, for sites that ignore synthetic clicks (auto-detaches when idle).' },
        wait_settle: { type: 'boolean', description: 'Wait briefly for DOM/network settle after click (default: true).' },
      },
    },
  },
  {
    name: 'type_text',
    description:
      'Enter text into an input, textarea, or contenteditable element (React/Vue/Angular compatible via native value setter + InputEvents). Supports clear, Enter submit, and CDP trusted typing.',
    inputSchema: {
      type: 'object',
      properties: {
        tab_id: { type: 'integer', description: 'Target tab ID (defaults to active tab).' },
        ref: { type: 'string', description: 'Element ref (e.g. "e3"). Omit all targets to type into the focused element.' },
        selector: { type: 'string', description: 'CSS selector fallback.' },
        ...TARGET_TEXT,
        text: { type: 'string', description: 'Text to enter. With trusted, newlines become Shift+Enter line breaks.' },
        clear: { type: 'boolean', description: 'Clear existing value first (default: true).' },
        press_enter: { type: 'boolean', description: 'Press Enter after typing (default: false).' },
        trusted: {
          type: 'boolean',
          description: 'Real keyboard input via the debugger: required by rich editors (WhatsApp, Slack, Notion, Google Docs). Auto-detaches when idle.',
        },
      },
      required: ['text'],
    },
  },
  {
    name: 'press_key',
    description:
      'Press a keyboard key or shortcut combo (e.g. "Enter", "Escape", "Tab", "ArrowDown", "Meta+k", "Control+a").',
    inputSchema: {
      type: 'object',
      properties: {
        tab_id: { type: 'integer', description: 'Target tab ID (defaults to active tab).' },
        key: { type: 'string', description: 'Key name or modifier combo (e.g. "Enter", "Control+k", "Shift+Tab").' },
        ref: { type: 'string', description: 'Optional element ref to focus first.' },
        ...TARGET_TEXT,
        repeat: { type: 'integer', description: 'Press the key this many times (1-100, default: 1).' },
        trusted: { type: 'boolean', description: 'Use CDP Input.dispatchKeyEvent (default: false).' },
      },
      required: ['key'],
    },
  },
  {
    name: 'scroll',
    description:
      'Scroll the page, a container (ref/selector, or the scrollable element under x/y), or scroll a ref into view (ref without direction). Waits for lazy-loaded content.',
    inputSchema: {
      type: 'object',
      properties: {
        tab_id: { type: 'integer', description: 'Target tab ID (defaults to active tab).' },
        direction: {
          type: 'string',
          enum: ['down', 'up', 'left', 'right', 'top', 'bottom'],
          description: 'Scroll direction.',
        },
        amount: { type: 'integer', description: 'Pixels to scroll (default: 600).' },
        ref: { type: 'string', description: 'Scroll this element into view (or scroll inside it if direction is set).' },
        selector: { type: 'string', description: 'CSS selector of container or target element.' },
        ...TARGET_TEXT,
        x: { type: 'number', description: 'Scroll the scrollable container under this viewport point.' },
        y: { type: 'number', description: 'Viewport Y for x/y container targeting.' },
      },
    },
  },
  {
    name: 'select_option',
    description: 'Select an option in a <select> dropdown or toggle a checkbox/radio element.',
    inputSchema: {
      type: 'object',
      properties: {
        tab_id: { type: 'integer', description: 'Target tab ID (defaults to active tab).' },
        ref: { type: 'string', description: 'Element ref.' },
        selector: { type: 'string', description: 'CSS selector fallback.' },
        ...TARGET_TEXT,
        value: { type: 'string', description: 'Option value or visible label text (or "true"/"false" for checkboxes).' },
      },
      required: ['value'],
    },
  },
  {
    name: 'batch_actions',
    description:
      'Run up to 25 actions in ONE call (click, hover, type, press_key, select, scroll, drag, wait_for, wait, navigate) with automatic settle after each step and a final diff snapshot. Steps can target by ref, selector or target_text, so a known flow (e.g. open chat, type, send) needs no read_page first.',
    inputSchema: {
      type: 'object',
      properties: {
        tab_id: { type: 'integer', description: 'Target tab ID (defaults to active tab).' },
        actions: {
          type: 'array',
          maxItems: 25,
          description: 'Ordered actions to run.',
          items: {
            type: 'object',
            properties: {
              action: {
                type: 'string',
                enum: ['click', 'hover', 'type', 'press_key', 'select', 'scroll', 'drag', 'wait_for', 'wait', 'navigate'],
              },
              ref: { type: 'string' },
              selector: { type: 'string' },
              target_text: { type: 'string', description: 'Target by visible text/label (not the text to type).' },
              target_role: { type: 'string' },
              trusted: { type: 'boolean', description: 'Real OS-level input for this step.' },
              x: { type: 'number' },
              y: { type: 'number' },
              click_count: { type: 'integer' },
              repeat: { type: 'integer' },
              ms: { type: 'integer', description: 'wait: sleep ms.' },
              from_ref: { type: 'string' },
              from_selector: { type: 'string' },
              from_text: { type: 'string' },
              to_ref: { type: 'string' },
              to_selector: { type: 'string' },
              to_text: { type: 'string' },
              text: { type: 'string' },
              value: { type: 'string' },
              key: { type: 'string' },
              url: { type: 'string' },
              direction: { type: 'string' },
              amount: { type: 'integer' },
              clear: { type: 'boolean' },
              press_enter: { type: 'boolean' },
              timeout_ms: { type: 'integer' },
              state: { type: 'string', enum: ['visible', 'hidden', 'attached', 'idle'] },
            },
            required: ['action'],
          },
        },
        stop_on_error: { type: 'boolean', description: 'Stop immediately if any step fails (default: true).' },
        trusted: {
          type: 'boolean',
          description: 'Use real OS-level input for every click/hover/type/press_key/drag step (rich editors like WhatsApp). Steps can override.',
        },
        return_snapshot: {
          type: 'string',
          enum: ['none', 'diff', 'full'],
          description: 'Return a snapshot after all steps complete (default: "diff").',
        },
      },
      required: ['actions'],
    },
  },
  {
    name: 'wait_for',
    description:
      'Smart wait without blind sleeping: wait for a selector, text appearance/disappearance, URL substring, or DOM+network idle.',
    inputSchema: {
      type: 'object',
      properties: {
        tab_id: { type: 'integer', description: 'Target tab ID (defaults to active tab).' },
        selector: { type: 'string', description: 'CSS selector to wait for.' },
        text: { type: 'string', description: 'Visible text substring to wait for.' },
        url_contains: { type: 'string', description: 'Wait until tab URL includes this substring.' },
        state: {
          type: 'string',
          enum: ['visible', 'hidden', 'idle'],
          description: 'Condition state (default: "visible", or "idle" for DOM/network settle).',
        },
        timeout_ms: { type: 'integer', description: 'Max wait ms (default: 10000).' },
        ms: { type: 'integer', description: 'Plain sleep for this many ms (max 30000) when no condition is given.' },
      },
    },
  },
  {
    name: 'screenshot',
    description:
      'Capture the visible viewport (image pixels = CSS pixels, so coordinates work directly with click x/y). annotate=true overlays numbered element refs; region=[x0,y0,x1,y1] zooms into an area at full resolution. Returns a screenshot id usable by upload_file.',
    inputSchema: {
      type: 'object',
      properties: {
        tab_id: { type: 'integer', description: 'Target tab ID (defaults to active tab).' },
        annotate: {
          type: 'boolean',
          description: 'Draw crisp numbered Set-of-Marks badges (e1, e2...) over interactive elements before capturing (default: false).',
        },
        format: { type: 'string', enum: ['jpeg', 'png'], description: 'Image format (default: "jpeg" for ~70% smaller payloads).' },
        quality: { type: 'integer', description: 'JPEG quality 30-100 (default: 75).' },
        region: {
          type: 'array',
          items: { type: 'number' },
          minItems: 4,
          maxItems: 4,
          description: 'Zoom: [x0, y0, x1, y1] viewport rectangle in CSS px, captured at device resolution.',
        },
      },
    },
  },
  {
    name: 'drag',
    description:
      'Drag from one element/point to another (HTML5 draggable, sortable lists, kanban cards, sliders, canvases). Give from_* and to_* as ref, selector, or x/y.',
    inputSchema: {
      type: 'object',
      properties: {
        tab_id: { type: 'integer', description: 'Target tab ID (defaults to active tab).' },
        from_ref: { type: 'string' },
        from_selector: { type: 'string' },
        from_text: { type: 'string', description: 'Drag source by visible text.' },
        from_x: { type: 'number' },
        from_y: { type: 'number' },
        to_ref: { type: 'string' },
        to_selector: { type: 'string' },
        to_text: { type: 'string', description: 'Drop target by visible text.' },
        to_x: { type: 'number' },
        to_y: { type: 'number' },
        trusted: { type: 'boolean', description: 'Use CDP trusted mouse input (default: false).' },
      },
    },
  },
  {
    name: 'upload_file',
    description:
      'Upload local files (paths) or a previous screenshot (screenshot_id) into a file input, or drop them onto a drop zone. Target by ref/selector (a file-upload ref, its label/button, or a drop zone) or x/y.',
    inputSchema: {
      type: 'object',
      properties: {
        tab_id: { type: 'integer', description: 'Target tab ID (defaults to active tab).' },
        paths: { type: 'array', items: { type: 'string' }, description: 'Absolute (or cwd-relative) local file paths.' },
        screenshot_id: { type: 'string', description: 'Upload a screenshot returned earlier by the screenshot tool.' },
        filename: { type: 'string', description: 'File name for screenshot_id uploads.' },
        ref: { type: 'string' },
        selector: { type: 'string' },
        ...TARGET_TEXT,
        x: { type: 'number' },
        y: { type: 'number' },
      },
    },
  },
  {
    name: 'record_gif',
    description:
      'Record the browser session as an animated GIF: "start" on a tab, act normally (a frame is captured after each action, clicks are marked), then "export" to save the .gif to disk.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['start', 'stop', 'export', 'clear', 'status'] },
        tab_id: { type: 'integer', description: 'Tab to record (start only; defaults to active tab).' },
        path: { type: 'string', description: 'export: where to save (default: ~/Downloads/brisktab-recording-<time>.gif).' },
        max_width: { type: 'integer', description: 'start: frame width cap in px (default: 800).' },
      },
      required: ['action'],
    },
  },
  {
    name: 'list_browsers',
    description: 'List browsers (Chrome/Brave/Arc/Edge profiles) with the extension connected, and which one this session uses.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'select_browser',
    description: 'Pin this session to a browser from list_browsers. Omit browser_id to go back to automatic.',
    inputSchema: {
      type: 'object',
      properties: { browser_id: { type: 'string' } },
    },
  },
  {
    name: 'handle_dialog',
    description:
      "Answer the next alert, confirm or prompt dialog the page shows (within 60 s). Call it before the action that opens the dialog. Without it, Brisktab answers dialogs its own actions open with Cancel (OK for an alert) and says so in that action's result, so a dialog never freezes the tab.",
    inputSchema: {
      type: 'object',
      properties: {
        tab_id: { type: 'integer', description: 'Target tab ID (defaults to active tab).' },
        accept: { type: 'boolean', description: 'true answers OK, false answers Cancel.' },
        prompt_text: { type: 'string', description: 'For a prompt dialog: the text to answer with (default: the text the page suggests).' },
      },
      required: ['accept'],
    },
  },
  {
    name: 'execute_js',
    description:
      'Execute JavaScript in the page MAIN world and return the JSON-serialized result. Supports async/await expressions.',
    inputSchema: {
      type: 'object',
      properties: {
        tab_id: { type: 'integer', description: 'Target tab ID (defaults to active tab).' },
        code: { type: 'string', description: 'JavaScript function body or expression to evaluate.' },
      },
      required: ['code'],
    },
  },
  {
    name: 'inspect_console',
    description:
      'Read captured console logs, warnings, errors, and uncaught exceptions from a tab (zero debugger infobar via lightweight ring buffer).',
    inputSchema: {
      type: 'object',
      properties: {
        tab_id: { type: 'integer', description: 'Target tab ID (defaults to active tab).' },
        level: { type: 'string', enum: ['all', 'error', 'warn', 'log', 'info'], description: 'Filter by level (default: "all").' },
        pattern: { type: 'string', description: 'Optional regex/substring filter.' },
        limit: { type: 'integer', description: 'Max entries (default: 50).' },
        clear: { type: 'boolean', description: 'Clear buffer after reading (default: false).' },
      },
    },
  },
  {
    name: 'inspect_network',
    description:
      'Read captured fetch/XHR (and optional CDP) network requests with status codes, durations, and response snippets.',
    inputSchema: {
      type: 'object',
      properties: {
        tab_id: { type: 'integer', description: 'Target tab ID (defaults to active tab).' },
        url_pattern: { type: 'string', description: 'Filter requests whose URL matches this substring/regex.' },
        failed_only: { type: 'boolean', description: 'Only return status >= 400 or network failures (default: false).' },
        limit: { type: 'integer', description: 'Max entries (default: 50).' },
        clear: { type: 'boolean', description: 'Clear buffer after reading (default: false).' },
      },
    },
  },
  {
    name: 'resize_window',
    description: 'Resize the Chrome window for responsive testing using presets or explicit width/height.',
    inputSchema: {
      type: 'object',
      properties: {
        tab_id: { type: 'integer', description: 'Target tab ID (defaults to active tab).' },
        preset: { type: 'string', enum: ['mobile', 'tablet', 'desktop', 'wide'], description: 'Preset viewport size.' },
        width: { type: 'integer', description: 'Window width in pixels.' },
        height: { type: 'integer', description: 'Window height in pixels.' },
      },
    },
  },
  {
    name: 'cdp_command',
    description:
      'Power-user escape hatch: execute any Chrome DevTools Protocol (CDP) method on a tab (attaches chrome.debugger lazily on demand).',
    inputSchema: {
      type: 'object',
      properties: {
        tab_id: { type: 'integer', description: 'Target tab ID (defaults to active tab).' },
        method: { type: 'string', description: 'CDP method name (e.g. "Performance.getMetrics", "Emulation.setDeviceMetricsOverride").' },
        params: { type: 'object', description: 'CDP method parameters.' },
        detach_after: { type: 'boolean', description: 'Detach debugger immediately after call (default: false).' },
      },
      required: ['method'],
    },
  },
];

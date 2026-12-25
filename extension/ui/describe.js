/**
 * Plain-language descriptions of agent actions for the popup and side panel.
 * Each returns { now, done, fail }: "Clicking "Submit"", "Clicked "Submit"", "Couldn't click "Submit"".
 */

const q = (s, n = 32) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t ? `“${t.length > n ? t.slice(0, n - 1) + '…' : t}”` : '';
};

export function hostOf(url) {
  try {
    const u = new URL(url);
    return u.host || u.protocol.replace(':', '');
  } catch {
    return '';
  }
}

function where(url) {
  if (!url) return '';
  try {
    const u = new URL(/^[a-z]+:/i.test(url) ? url : `https://${url}`);
    const path = u.pathname === '/' ? '' : u.pathname;
    return (u.host + path).slice(0, 48);
  } catch {
    return String(url).slice(0, 48);
  }
}

function element(args = {}, target = '') {
  if (target) return q(target);
  if (args.target_text) return q(args.target_text);
  if (args.selector) return args.selector.slice(0, 40);
  if (typeof args.x === 'number') return `the point ${Math.round(args.x)}, ${Math.round(args.y)}`;
  return '';
}

const join = (...parts) => parts.filter(Boolean).join(' ');

/** @returns {{now: string, done: string, fail: string, code?: string}} */
export function describeAction(tool, args = {}, target = '') {
  const el = element(args, target);
  const forms = (now, done, base, rest = '') => ({
    now: join(now, rest),
    done: join(done, rest),
    fail: join(`Couldn't ${base}`, rest),
  });

  switch (tool) {
    case 'tabs_list':
      return forms('Listing', 'Listed', 'list', 'tabs');
    case 'tab_create':
      return forms('Opening', 'Opened', 'open', args.url ? where(args.url) : 'a new tab');
    case 'tab_close': {
      const n = args.tab_ids?.length || 1;
      return forms('Closing', 'Closed', 'close', n === 1 ? 'a tab' : `${n} tabs`);
    }
    case 'tab_focus':
      return forms('Switching', 'Switched', 'switch', 'tabs');
    case 'navigate':
      if (args.url === 'back') return forms('Going', 'Went', 'go', 'back');
      if (args.url === 'forward') return forms('Going', 'Went', 'go', 'forward');
      if (args.url === 'reload') return forms('Reloading', 'Reloaded', 'reload', 'the page');
      return forms('Opening', 'Opened', 'open', where(args.url));
    case 'read_page':
      return forms('Reading', 'Read', 'read', args.diff ? 'what changed' : 'the page');
    case 'read_tabs_batch':
      return forms('Reading', 'Read', 'read', `${args.tab_ids?.length || 0} tabs`);
    case 'extract_text':
      return forms('Reading', 'Read', 'read', 'the page text');
    case 'find_elements':
      return forms('Looking for', 'Looked for', 'find', q(args.query) || 'elements');
    case 'click':
      if (args.hover_only) return forms('Hovering over', 'Hovered over', 'hover over', el);
      if (args.click_count === 2) return forms('Double-clicking', 'Double-clicked', 'double-click', el);
      if (args.click_count >= 3) return forms('Triple-clicking', 'Triple-clicked', 'triple-click', el);
      return forms('Clicking', 'Clicked', 'click', el);
    case 'type_text': {
      const into = el ? `into ${el}` : '';
      return forms('Typing', 'Typed', 'type', join(q(args.text, 24), into));
    }
    case 'press_key':
      return forms('Pressing', 'Pressed', 'press', join(args.key, args.repeat > 1 ? `${args.repeat} times` : ''));
    case 'scroll':
      return forms('Scrolling', 'Scrolled', 'scroll', args.direction || (el ? `to ${el}` : 'down'));
    case 'select_option':
      return forms('Choosing', 'Chose', 'choose', q(args.value));
    case 'drag':
      return forms(
        'Dragging',
        'Dragged',
        'drag',
        join(q(args.from_text) || args.from_selector, args.to_text || args.to_selector ? `onto ${q(args.to_text) || args.to_selector}` : '')
      );
    case 'upload_file': {
      const names = (args.files || []).map((f) => f.name).filter(Boolean);
      const what = names.length > 1 ? `${names.length} files` : names[0] || args.filename || 'a screenshot';
      return forms('Uploading', 'Uploaded', 'upload', what);
    }
    case 'batch_actions':
      return forms('Running', 'Ran', 'run', `${args.actions?.length || 0} steps`);
    case 'wait_for':
      if (args.text) return forms('Waiting for', 'Waited for', 'find', q(args.text));
      if (args.selector) return forms('Waiting for', 'Waited for', 'find', args.selector.slice(0, 40));
      return forms('Waiting for', 'Waited for', 'wait for', 'the page to settle');
    case 'handle_dialog':
      return forms('Setting', 'Set', 'set', `the page's next dialog to ${args.accept === false ? 'Cancel' : 'OK'}`);
    case 'screenshot':
      return forms('Taking', 'Took', 'take', args.region ? 'a close-up screenshot' : 'a screenshot');
    case 'record_gif': {
      const a = args.action || 'status';
      if (a === 'start') return forms('Starting', 'Started', 'start', 'a GIF recording');
      if (a === 'export') return forms('Saving', 'Saved', 'save', 'the GIF recording');
      if (a === 'stop') return forms('Stopping', 'Stopped', 'stop', 'the GIF recording');
      return forms('Checking', 'Checked', 'check', 'the GIF recording');
    }
    case 'execute_js':
      return { ...forms('Running', 'Ran', 'run', 'a script on the page'), code: String(args.code || '').slice(0, 300) };
    case 'inspect_console':
      return forms('Reading', 'Read', 'read', 'the console');
    case 'inspect_network':
      return forms('Reading', 'Read', 'read', 'network requests');
    case 'resize_window':
      return forms('Resizing', 'Resized', 'resize', 'the window');
    case 'cdp_command':
      return forms('Sending', 'Sent', 'send', `DevTools command ${args.method || ''}`.trim());
    case 'history_search':
      return forms('Searching', 'Searched', 'search', join('your history', args.query ? `for ${q(args.query)}` : ''));
    case 'bookmarks_search':
      return forms('Searching', 'Searched', 'search', join('your bookmarks', args.query ? `for ${q(args.query)}` : ''));
    case 'downloads':
      if (args.action === 'wait') return forms('Waiting for', 'Got', 'get', join('a download', q(args.filename_contains)));
      return forms('Checking', 'Checked', 'check', 'your downloads');
    default:
      return forms('Running', 'Ran', 'run', tool);
  }
}

export function formatDuration(ms) {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  return `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)} s`;
}

export function formatAgo(ts, now = Date.now()) {
  const s = Math.round((now - ts) / 1000);
  if (s < 5) return 'just now';
  if (s < 60) return `${s} s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  return new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

export function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** The status line for the popup and side panel: which apps are connected, by name when known. */
export function connectionLabel({ bridge, settings }) {
  if (settings?.paused) return { state: 'paused', text: 'Paused' };
  if (!bridge?.connected) return { state: 'offline', text: 'Not connected' };
  const n = bridge.sessions || 0;
  if (n === 0) return { state: 'waiting', text: 'Ready, no AI app connected' };
  const names = [...new Set(bridge.apps || [])];
  const blocked = new Set(settings?.blockedApps || []);
  const on = names.filter((name) => !blocked.has(name));
  if (names.length && on.length === 0) return { state: 'waiting', text: `${listNames(names)} connected, turned off` };
  if (on.length && on.length >= n) return { state: 'live', text: `Connected to ${listNames(on)}` };
  return { state: 'live', text: n === 1 ? 'Connected to your AI app' : `Connected to ${n} AI app sessions` };
}

export function listNames(names) {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

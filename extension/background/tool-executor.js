import { VIEWPORT_PRESETS, TAB_GROUP_COLORS } from '../shared/constants.js';
import { blockRuleFor, blockedSiteMessage, isRestrictedChromeUrl } from '../shared/permissions.js';
import { formatFullSnapshot, diffSnapshots } from '../shared/snapshot-diff.js';
import { historySearch, bookmarksSearch, downloadsList, downloadsWait } from './browser-data.js';

// Keep in sync with ENGINE_VERSION in content/dom-engine.js.
const ENGINE_VERSION = '1.12.0';

// After an action, wait until the DOM is quiet this long (and fetches finished), capped at max.
const ACTION_SETTLE = { quiet_ms: 50, max_ms: 2000 };
const LOAD_SETTLE = { quiet_ms: 60, max_ms: 1500 };
// How often the service worker checks a hidden page's settle (see workerSettle).
const SETTLE_POLL_MS = 20;
// Tools that never act on a page's content, so they don't need a page load to settle first.
// navigate replaces the page, so settling the old one would be wasted.
const NO_SETTLE_TOOLS = new Set([
  'tabs_list', 'tab_create', 'tab_close', 'tab_focus', 'navigate', 'batch_actions', 'list_browsers',
  'select_browser', 'history_search', 'bookmarks_search', 'downloads',
]);

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * "example.com" -> https, "localhost:3000" / "127.0.0.1:8080" -> http, real URLs untouched.
 * (A bare "host:port" looks like "scheme:" to a naive regex, so schemes are matched explicitly.)
 */
const hasTarget = (a) => !!(a && (a.ref || a.selector || a.target_text));

/** The element-targeting fields of a tool call (ref > selector > target_text, else x/y). */
function pickTarget(a, withPoint = false) {
  const t = { ref: a.ref, selector: a.selector, target_text: a.target_text, target_role: a.target_role };
  if (withPoint) Object.assign(t, { x: a.x, y: a.y });
  return t;
}

// What Chrome's network errors mean for the person, so the agent can tell them or fix the address.
const NET_ERROR_HINTS = [
  [/NAME_NOT_RESOLVED|NAME_RESOLUTION_FAILED/, "the address doesn't exist, or there's no internet connection"],
  [/INTERNET_DISCONNECTED|NETWORK_CHANGED/, "there's no internet connection"],
  [/CONNECTION_REFUSED/, 'nothing is answering at that address (if it is a local server, is it running?)'],
  [/CONNECTION_TIMED_OUT|TIMED_OUT/, "the site didn't respond"],
  [/CONNECTION_(RESET|CLOSED)|EMPTY_RESPONSE/, 'the site closed the connection'],
  [/CERT_|SSL_/, "the site's security certificate isn't valid"],
  [/BLOCKED_BY_CLIENT/, 'another extension, such as an ad blocker, blocked it'],
  [/BLOCKED_BY_ADMINISTRATOR|BLOCKED_BY_POLICY/, 'a browser policy blocks this site'],
  [/FILE_NOT_FOUND/, "the file doesn't exist"],
  [/UNSAFE_PORT/, 'Chrome refuses to open that port'],
  [/TOO_MANY_REDIRECTS/, 'the site redirects in a loop'],
];

// Chrome's own error strings, as Chrome words them, and what they mean for the agent: what
// happened and what to do next. Messages that match none pass through unchanged.
const CHROME_ERRORS = [
  [
    // A blank tab gets Chrome's "can't access" errors too: say what's really wrong.
    (raw, url) =>
      // Chrome words it two ways, depending on whether the tab's first document has committed.
      /^Cannot access contents of url "about:blank"|^Cannot access "about:blank"/.test(raw) ||
      (/^Cannot access contents/.test(raw) && (url === '' || /^about:blank/.test(url || '')))
        ? []
        : null,
    () => "This tab is blank (about:blank), so there's nothing to read or act on yet. Open a page in it with navigate first.",
  ],
  [/^No tab with id: (\d+)\.?$/, (m) => `Tab ${m[1]} isn't open anymore (it was closed). Call tabs_list to see the open tabs.`],
  [/^No window with id: (\d+)\.?$/, (m) => `Window ${m[1]} isn't open anymore. Call tabs_list to see the open windows and tabs.`],
  [
    /^Tabs cannot be edited right now/,
    () => "Chrome refused to change tabs because the user is dragging a tab. Wait a second, then try again.",
  ],
  [
    /^Frame with ID \d+ is showing error page/,
    () => "The tab is showing Chrome's error page (the page failed to load), so there's nothing to read or act on. Load the page again with navigate, or check the address.",
  ],
  [
    /^No frame with id (\d+) in tab/,
    (m) => `Frame ${m[1]} isn't in this tab anymore (the page navigated, or the frame was removed). Call read_page to see the page as it is now.`,
  ],
  [
    /^Frame with ID \d+ was removed|^Could not establish connection\. Receiving end does not exist|^The message port closed before a response was received/,
    (_m, tool) => `The page navigated or reloaded while ${tool} was running. Call read_page to see the new page, and check whether the action happened before trying it again.`,
  ],
  [
    /^Cannot access contents of url "file:|^Cannot access a file:|^Cannot navigate to a file URL without local file access/,
    () => FILE_ACCESS_OFF,
  ],
  [
    /^Cannot access a chrome:\/\/ URL|^Cannot access a chrome-extension:\/\/ URL|^The extensions gallery cannot be scripted|^Cannot access contents of the page|^Cannot access contents of url/,
    (_m, tool) => `Chrome doesn't let extensions read or act on this page (Chrome's own pages, other extensions and the Chrome Web Store are off-limits), so ${tool} can't run here. Use a normal web page, or ask the user to do this step.`,
  ],
  [
    /cannot be scripted due to an ExtensionsSettings policy/,
    () => "The user's organization blocks extensions on this site (a Chrome policy), so Brisktab can't read or act on it. Tell the user.",
  ],
  [
    /^Another debugger is already attached to the tab/,
    (_m, tool) => `Another extension, or DevTools, is already using Chrome's debugger on this tab, and ${tool} needs it. Ask the user to close DevTools on this tab or turn off the other extension, or use another tab. (Plain clicks and typing, without trusted: true, don't need the debugger.)`,
  ],
  [
    /^Debugger is not attached to the tab|^Detached while handling command/,
    (_m, tool) => `Chrome stopped Brisktab's debugger on this tab during ${tool} (the user may have clicked Cancel on Chrome's "started debugging this browser" bar, or opened DevTools). Check the page with read_page, then try again.`,
  ],
  [
    /^\{"code":(-?\d+)/,
    (_m, tool, args, raw) => {
      let e = {};
      try { e = JSON.parse(raw); } catch {}
      const what = tool === 'cdp_command' && args?.method ? args.method : 'the command';
      return `Chrome's debugger rejected ${what}: ${e.message || raw}${e.data ? ` (${e.data})` : ''}.`;
    },
  ],
];

const FILE_ACCESS_OFF =
  "Brisktab can't read or act on file:// pages until the user allows it: chrome://extensions, then Brisktab, Details, \"Allow access to file URLs\". Ask the user to turn it on, or open the file from a local server (http://localhost) instead.";

/** One dialog the engine answered, said for the agent: what the page asked and what it got. */
export function describeDialog(d) {
  const what = d.type === 'alert' ? 'an alert' : `a ${d.type} dialog`;
  if (d.type === 'alert') return `The page showed ${what}: ${JSON.stringify(d.message)}. Brisktab closed it (OK).`;
  const answer = d.accept ? (d.type === 'prompt' ? `OK with the text ${JSON.stringify(d.promptText ?? '')}` : 'OK') : 'Cancel';
  if (d.asked) return `The page showed ${what}: ${JSON.stringify(d.message)}. Brisktab answered ${answer}, as handle_dialog asked.`;
  return (
    `The page showed ${what}: ${JSON.stringify(d.message)}. Brisktab answered Cancel, which changes nothing. ` +
    `If the user wants OK, call handle_dialog with accept: true${d.type === 'prompt' ? ' and prompt_text' : ''}, then do the action again.`
  );
}

/** A dialog the user's page has open, which freezes it: what the agent should do. */
export function dialogOpenMessage(d, tabId) {
  const what = d.type === 'alert' ? 'an alert' : `a ${d.type} dialog`;
  return (
    `Tab ${tabId} is showing ${what} from the page: ${JSON.stringify(d.message || '')}. The page is frozen until it's answered, ` +
    "and Chrome doesn't let an extension answer a dialog that is already open. Ask the user to answer it in Chrome (or navigate the tab away), then try again. " +
    'To have Brisktab answer the next one itself, call handle_dialog before the action that opens it.'
  );
}

/** A raw Chrome error, said so that the agent knows what happened and what to do next. */
export function explainChromeError(message, tool = 'this tool', args = {}, tabUrl) {
  const raw = String(message || '');
  for (const [match, say] of CHROME_ERRORS) {
    const m = typeof match === 'function' ? match(raw, tabUrl) : match.exec(raw);
    if (m) return say(m, tool, args, raw);
  }
  return raw;
}

/** What went wrong with a page load, as { error } (it failed) or { note } (worth knowing). */
export function navigationProblem(nav, target, timeoutMs) {
  const where = String(target || 'the page');
  if (nav?.outcome === 'closed') return { error: `The tab was closed while ${where} was loading.` };
  if (nav?.outcome === 'error') {
    if (/ERR_ABORTED/.test(nav.error)) {
      return { note: 'The navigation stopped before a new page loaded: the address may have started a download, or the page sent the tab elsewhere. Check the tab before going on.' };
    }
    const hint = NET_ERROR_HINTS.find(([re]) => re.test(nav.error))?.[1];
    return { error: `Couldn't load ${where}: ${nav.error}${hint ? ` (${hint})` : ''}. The tab is showing Chrome's error page.` };
  }
  if (nav?.outcome === 'timeout') {
    return { note: `The page was still loading after ${Math.round(timeoutMs / 1000)} s. It may be usable anyway: check with read_page or wait_for.` };
  }
  return {};
}

export function normalizeUrl(input) {
  const t = String(input || '').trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t) || /^(about|data|javascript|mailto|blob|view-source):/i.test(t)) return t;
  if (/^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|0\.0\.0\.0)(:\d+)?(\/|$)/i.test(t)) return `http://${t}`;
  return `https://${t}`;
}

/** Where a call will send a tab, normalized as navigate does (back, forward and reload are unknown ahead). */
export function destinationUrls(tool, args) {
  const urls = [];
  const add = (u) => {
    const t = String(u || '').trim();
    if (t && !['back', 'forward', 'reload'].includes(t)) urls.push(normalizeUrl(t));
  };
  if (tool === 'navigate' || tool === 'tab_create') add(args?.url);
  if (tool === 'batch_actions' && Array.isArray(args?.actions)) {
    for (const step of args.actions) if (step?.action === 'navigate') add(step.url);
  }
  return urls;
}

export class ToolExecutor {
  constructor({ cdp, media, getSettings, afterAction }) {
    this.cdp = cdp;
    this.media = media;
    this.getSettings = getSettings;
    // Called after each successful page action (including every batch step): (tool, tabId, result)
    this.afterAction = afterAction || (() => {});

    // tabId -> last captured raw snapshot (for incremental diffing)
    this.snapshotCache = new Map();

    // Page dialogs: ones the engine answered (reported with the next result), ones the page
    // has open now (tabId -> { type, message }), and calls waiting on a tab that froze.
    this.dialogLog = [];
    this.openDialogs = new Map();
    this.dialogWaiters = new Map();

    // tabId -> boolean (fast-path cache to avoid re-injecting scripts on every call!)
    this.injectedTabs = new Set();
    this.monitoredTabs = new Set();
    // Tabs whose last page load has not settled yet: the next action on them settles it first.
    this.pendingSettle = new Set();

    // sessionId -> { groupId, color, label }
    this.sessionGroups = new Map();
    this._colorIdx = 0;

    chrome.tabs.onRemoved.addListener((tabId) => {
      this.snapshotCache.delete(tabId);
      this.injectedTabs.delete(tabId);
      this.monitoredTabs.delete(tabId);
      this.pendingSettle.delete(tabId);
    });

    chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
      if (changeInfo.status === 'loading') {
        this.injectedTabs.delete(tabId);
        this.monitoredTabs.delete(tabId);
        this.openDialogs.delete(tabId); // leaving a page closes its dialogs
      }
    });
    chrome.tabs.onRemoved.addListener((tabId) => this.openDialogs.delete(tabId));
  }

  /** The page in tabId opened a dialog Brisktab didn't answer: calls waiting on it fail now. */
  onDialogOpened(tabId, dialog) {
    const d = { type: String(dialog?.type || 'alert'), message: String(dialog?.message || '').slice(0, 500) };
    this.openDialogs.set(tabId, d);
    for (const reject of this.dialogWaiters.get(tabId) || []) reject(Object.assign(new Error(dialogOpenMessage(d, tabId)), { btDialog: true }));
    this.dialogWaiters.delete(tabId);
  }

  onDialogClosed(tabId) {
    this.openDialogs.delete(tabId);
  }

  /**
   * Before working on a tab with a dialog open: is it still open? A no-op script answers once
   * it's closed. Nothing else is sent, so no action can run later, when the user answers it.
   */
  async assertNoOpenDialog(tabId) {
    const d = this.openDialogs.get(tabId);
    if (!d) return;
    const answered = await Promise.race([
      chrome.scripting.executeScript({ target: { tabId }, func: () => 1 }).then(() => true, () => true),
      sleep(400).then(() => false),
    ]);
    if (answered) {
      this.openDialogs.delete(tabId);
      return;
    }
    throw Object.assign(new Error(dialogOpenMessage(d, tabId)), { btDialog: true });
  }

  /** promise, or a dialog error as soon as the page in tabId opens a dialog nobody answers. */
  async _unlessDialog(tabId, promise) {
    let reject;
    const opened = new Promise((_, r) => (reject = r));
    const waiters = this.dialogWaiters.get(tabId) || new Set();
    waiters.add(reject);
    this.dialogWaiters.set(tabId, waiters);
    try {
      return await Promise.race([promise, opened]);
    } finally {
      waiters.delete(reject);
    }
  }

  _noteDialogs(tabId, list) {
    if (!Array.isArray(list) || !list.length) return;
    const now = Date.now();
    for (const d of list) this.dialogLog.push({ tabId, at: now, text: describeDialog(d) });
    this.dialogLog = this.dialogLog.filter((e) => now - e.at < 120000).slice(-20);
  }

  /** The dialog notes for tabId (any tab when it's not known), taken so they're said once. */
  _takeDialogNotes(tabId) {
    const mine = this.dialogLog.filter((e) => tabId == null || e.tabId === tabId);
    if (mine.length) this.dialogLog = this.dialogLog.filter((e) => !mine.includes(e));
    return mine.map((e) => e.text);
  }

  async _tabUrl(tabId) {
    try {
      return (await this.resolveTab(tabId)).url || '';
    } catch {
      return undefined;
    }
  }

  /**
   * execute_js for a page whose Content-Security-Policy forbids compiling strings (GitHub, Google,
   * banks...): Chrome's debugger evaluates code exempt from page CSP. Same rules as in the page:
   * an expression or else a function body, decided by compiling (which runs nothing).
   */
  async evalWithDebugger(tabId, code) {
    const forms = [`(async () => (${code}\n))()`, `(async () => { ${code}\n})()`];
    this.cdp.hold(tabId);
    try {
      let expression = null;
      let syntax = '';
      await this.cdp.sendCommand(tabId, 'Runtime.enable'); // compileScript needs it; enabling twice is harmless
      for (const form of forms) {
        const c = await this.cdp.sendCommand(tabId, 'Runtime.compileScript', { expression: form, sourceURL: '', persistScript: false });
        if (!c.exceptionDetails) {
          expression = form;
          break;
        }
        syntax = String(c.exceptionDetails.exception?.description || c.exceptionDetails.text || '').split('\n')[0];
      }
      if (!expression) {
        return {
          ok: false,
          error: `The code didn't run: JavaScript syntax error, ${syntax.replace(/^SyntaxError: /, '')}. execute_js runs an expression, or the body of an async function (use return to give back a value).`,
        };
      }
      let r;
      try {
        r = await this.cdp.sendCommand(tabId, 'Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      } catch (err) {
        // The code ran; only its result couldn't be sent back (a circular object such as window).
        return {
          ok: true,
          value: null,
          note: `The code ran, but its result can't be sent as JSON (${String(err?.message || err).replace(/^\{.*"message":"([^"]+)".*\}$/, '$1')}). Return plain data instead (strings, numbers, booleans, arrays, plain objects).`,
        };
      }
      if (r.exceptionDetails) {
        const ex = r.exceptionDetails.exception || {};
        if (ex.type === 'object' && ex.subtype === 'error') {
          const [first, ...frames] = String(ex.description || '').split('\n');
          const where = frames.filter((l) => /\((https?|file):|at (https?|file):/.test(l)).slice(0, 5);
          return { ok: false, error: [`The code threw ${first}`, ...where].join('\n') };
        }
        const value = 'value' in ex ? JSON.stringify(ex.value) : ex.description || ex.type;
        return { ok: false, error: `The code threw the value ${value}` };
      }
      const res = r.result || {};
      if (res.type === 'undefined') return { ok: true, value: null };
      // NaN, Infinity, -0: what JSON makes of them in the page, null.
      if (res.type === 'number' && res.unserializableValue) return { ok: true, value: null };
      if (res.type !== 'function' && res.type !== 'symbol' && res.type !== 'bigint' && 'value' in res) return { ok: true, value: res.value };
      const kind = res.type === 'bigint' ? 'BigInt' : res.type;
      return {
        ok: true,
        value: null,
        note: `The code ran, but its result (a ${kind}) can't be sent as JSON. Return plain data instead (strings, numbers, booleans, arrays, plain objects).`,
      };
    } finally {
      this.cdp.touch(tabId);
    }
  }

  /** The agent's message if the user blocked this URL in Brisktab, else ''. */
  _blocked(url, opts) {
    const rule = blockRuleFor(url, this.getSettings?.());
    return rule ? blockedSiteMessage(url, rule, opts) : '';
  }

  /** A navigation can end on a blocked site (a redirect, back): say so, and show nothing of it. */
  _landedOnBlocked(tab, extra = {}) {
    const blocked = this._blocked(tab.url);
    return blocked ? { tabId: tab.id, url: tab.url, blocked: true, ...extra, note: `The tab ended up on ${tab.url}. ${blocked}` } : null;
  }

  /** Throws a clear error for pages Chrome won't let an extension script. */
  async assertScriptable(tab, tool = 'this tool') {
    if (isRestrictedChromeUrl(tab.url)) {
      throw new Error(
        `Chrome doesn't let extensions read or act on ${tab.url} (Chrome's own pages, other extensions and the Chrome Web Store are off-limits), so ${tool} can't run here. Use a normal web page, or ask the user to do this step.`
      );
    }
    if (/^file:/i.test(tab.url || '') && !(await chrome.extension.isAllowedFileSchemeAccess().catch(() => true))) {
      throw new Error(FILE_ACCESS_OFF);
    }
  }

  async resolveTab(tabId) {
    if (typeof tabId === 'number') {
      try {
        return await chrome.tabs.get(tabId);
      } catch {
        throw new Error(`Tab ${tabId} not found. Call tabs_list to inspect open tabs.`);
      }
    }
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (active) return active;
    const [anyActive] = await chrome.tabs.query({ active: true });
    if (anyActive) return anyActive;
    throw new Error('No active Chrome tab found. Call tab_create to open one.');
  }

  async ensureInjected(tabId, { monitor = false } = {}) {
    const tab = await this.resolveTab(tabId);
    await this.assertScriptable(tab);

    // The MAIN-world monitor is injected alongside the engine (in parallel, so no extra latency):
    // console/network capture then starts the first time the agent touches a tab, and the
    // engine's settle() can see in-flight requests.
    const jobs = [];
    if (!this.injectedTabs.has(tab.id)) {
      jobs.push(
        chrome.scripting
          .executeScript({ target: { tabId: tab.id }, files: ['content/dom-engine.js'] })
          .then(() => this.injectedTabs.add(tab.id))
      );
    }
    if (!this.monitoredTabs.has(tab.id)) {
      jobs.push(
        chrome.scripting
          .executeScript({ target: { tabId: tab.id }, world: 'MAIN', files: ['content/page-monitor.js'] })
          .then(() => this.monitoredTabs.add(tab.id))
          .catch(() => {})
      );
    }
    await Promise.all(jobs);
    return tab;
  }

  /**
   * Install the network monitor as soon as an agent navigation commits, before the page's load
   * handlers run: the settle can then wait for the requests a page starts by itself after load,
   * which is how most apps fetch their content. Only tabs the agent navigates get it.
   */
  injectMonitorEarly(tabId) {
    chrome.scripting
      .executeScript({ target: { tabId }, world: 'MAIN', files: ['content/page-monitor.js'], injectImmediately: true })
      .catch(() => {});
  }

  async callDom(tabId, method, args = {}, { timeoutMs = 8000 } = {}) {
    // A page load this tab still owes a settle: do it in the same call, before the method runs.
    if (this.pendingSettle.delete(tabId)) {
      args = { ...args, __presettle: { ...LOAD_SETTLE, credit: true } };
      timeoutMs += LOAD_SETTLE.max_ms;
    }
    await this.assertNoOpenDialog(tabId);
    const withTimeout = (promise) =>
      Promise.race([
        this._unlessDialog(tabId, promise),
        new Promise((_, reject) =>
          setTimeout(
            () =>
              reject(
                Object.assign(
                  new Error(
                    `The page didn't respond within ${Math.round(timeoutMs / 1000)} s: it may be frozen, very busy, or showing a dialog such as an alert. ` +
                      'Take a screenshot to see it, or ask the user to check the tab.'
                  ),
                  { btTimeout: true }
                )
              ),
            timeoutMs
          )
        ),
      ]);

    const run = () =>
      withTimeout(
        chrome.scripting.executeScript({
          target: { tabId },
          func: async (m, a, version) => {
            const engine = window.__BT_DOM_ENGINE__;
            if (!engine || engine.version !== version || typeof engine[m] !== 'function') {
              return { __btNeedsInject: true };
            }
            // Chrome drops exceptions thrown here, so engine errors travel back as data.
            try {
              if (a?.__presettle) {
                const pre = await engine.settle(a.__presettle);
                if (pre?.hidden) return { __btHidden: true };
              }
              const settleOpts = a?.__settle;
              const dc = engine.dialogControl;
              dc?.begin();
              try {
                const value = await engine[m](a);
                if (settleOpts) {
                  const st = await engine.settle(settleOpts);
                  if (st?.hidden) return { __btOk: true, value, __btSettleHidden: true, __btDialogs: dc?.take() };
                  if (value && typeof value === 'object') value.settledMs = st.waitedMs;
                }
                return { __btOk: true, value, __btDialogs: dc?.take() };
              } finally {
                dc?.end();
              }
            } catch (err) {
              return { __btError: String(err?.message || err), __btDialogs: window.__BT_DOM_ENGINE__?.dialogControl?.take() };
            }
          },
          args: [method, args, ENGINE_VERSION],
        })
      );

    return this._callDomRun(tabId, method, args, timeoutMs, run, withTimeout);
  }

  async _callDomRun(tabId, method, args, timeoutMs, run, withTimeout) {
    const failed = (r) => {
      this._noteDialogs(tabId, r.__btDialogs);
      return new Error(r.__btError);
    };
    // A hidden page left its settle to the service worker (see the engine's settle()).
    const finish = async (r) => {
      this._noteDialogs(tabId, r.__btDialogs);
      if (r.__btHidden) {
        await this.workerSettle(tabId);
        const { __presettle, ...rest } = args;
        return this.callDom(tabId, method, rest, { timeoutMs });
      }
      const value = r.value;
      if (r.__btSettleHidden || (method === 'settle' && value?.hidden)) {
        const st = await this.workerSettle(tabId);
        if (method === 'settle') return st;
        if (value && typeof value === 'object') value.settledMs = st.waitedMs;
      }
      return value;
    };

    // Fast path: 1 single IPC call if already injected!
    if (this.injectedTabs.has(tabId)) {
      let fast;
      try {
        [fast] = await run();
      } catch (err) {
        // A page that didn't answer (or froze on a dialog) won't answer a second injection either.
        if (err?.btTimeout || err?.btDialog) throw err;
        // Otherwise (the document was replaced), fall through to a full inject.
      }
      if (fast?.result?.__btOk || fast?.result?.__btHidden) return finish(fast.result);
      if (fast?.result?.__btError) throw failed(fast.result);
      this.injectedTabs.delete(tabId);
    }

    await withTimeout(this.ensureInjected(tabId, { monitor: false }));
    const [res] = await run();
    if (res?.result?.__btError) throw failed(res.result);
    if (res?.result?.__btOk || res?.result?.__btHidden) return finish(res.result);
    throw new Error(`DOM engine method "${method}" unavailable after injection`);
  }

  /** Time a hidden page's settle from here; the page records activity, settleProbe judges it. */
  async workerSettle(tabId) {
    for (;;) {
      await sleep(SETTLE_POLL_MS);
      const p = await this.callDom(tabId, 'settleProbe', {}).catch(() => ({ done: true, waitedMs: 0, capped: true }));
      if (p.done) return p;
    }
  }

  async ensureSessionGroup(sessionId, tabId) {
    const settings = this.getSettings();
    if (!settings?.autoGroupTabs || !chrome.tabGroups) return null;

    let entry = this.sessionGroups.get(sessionId);
    if (entry?.groupId) {
      try {
        await chrome.tabGroups.get(entry.groupId);
        await chrome.tabs.group({ groupId: entry.groupId, tabIds: [tabId] });
        return entry.groupId;
      } catch {
        // group no longer exists, recreate below
      }
    }

    try {
      const groupId = await chrome.tabs.group({ tabIds: [tabId] });
      const color = TAB_GROUP_COLORS[this._colorIdx++ % TAB_GROUP_COLORS.length];
      const suffix = this.sessionGroups.size > 0 ? ` ${this.sessionGroups.size + 1}` : '';
      await chrome.tabGroups.update(groupId, {
        title: `Brisktab${suffix}`,
        color,
        collapsed: false,
      });
      this.sessionGroups.set(sessionId, { groupId, color });
      return groupId;
    } catch {
      return null;
    }
  }

  /**
   * Run `trigger` (which starts a navigation and may return the tab id, e.g. tabs.create) and wait
   * on webNavigation events for the top frame - no fixed sleeps. Listeners are registered before
   * the trigger runs, so fast loads can't be missed, and a tab that still reports "complete" for
   * the previous page can't end the wait early.
   */
  async waitForNavigation(tabId, trigger, { waitUntil = 'settle', timeoutMs = 15000, alreadyStarted = false } = {}) {
    let targetId = tabId;
    // alreadyStarted: events may have fired before we subscribed, so rely on status polling too.
    let committed = alreadyStarted;
    let domReady = false;
    let navError = ''; // Chrome's net error code, e.g. net::ERR_NAME_NOT_RESOLVED
    let finish;
    const done = new Promise((r) => (finish = r));
    const mine = (d) => d.frameId === 0 && targetId !== null && d.tabId === targetId;
    const seen = []; // events that arrive before tabs.create resolves with the id
    const on = (kind) => (d) => {
      if (d.frameId !== 0) return;
      if (targetId === null) return seen.push([kind, d]);
      if (!mine(d)) return;
      handle(kind, d);
    };
    const handle = (kind, d) => {
      if (kind === 'error') navError = d?.error || 'net::ERR_FAILED';
      if (kind === 'committed') {
        committed = true;
        this.injectMonitorEarly(targetId);
      }
      if (kind === 'error') return finish(kind);
      // A same-document navigation only ends the wait if no cross-document load is in progress.
      if (kind === 'samedoc') return committed ? undefined : finish(kind);
      if (kind === 'dom') {
        domReady = true;
        if (waitUntil === 'domcontentloaded') return finish(kind);
        // Don't let slow trackers hold us after DOMContentLoaded: give "load" a short window.
        if (waitUntil === 'settle') setTimeout(() => finish('dom+grace'), 1000);
      }
      if (kind === 'complete') finish(kind);
    };
    const listeners = [
      [chrome.webNavigation.onCommitted, on('committed')],
      [chrome.webNavigation.onDOMContentLoaded, on('dom')],
      [chrome.webNavigation.onCompleted, on('complete')],
      [chrome.webNavigation.onErrorOccurred, on('error')],
      [chrome.webNavigation.onReferenceFragmentUpdated, on('samedoc')],
      [chrome.webNavigation.onHistoryStateUpdated, on('samedoc')],
    ];
    for (const [ev, fn] of listeners) ev.addListener(fn);
    const timer = setTimeout(() => finish('timeout'), timeoutMs);
    // bfcache restores (back/forward) may skip DOMContentLoaded/onCompleted: poll tab status once committed.
    const poll = setInterval(async () => {
      if (!committed || targetId === null) return;
      const t = await chrome.tabs.get(targetId).catch(() => null);
      if (!t) finish('closed');
      else if (t.status === 'complete') finish('status');
    }, 100);

    let outcome;
    try {
      const ret = await trigger();
      if (targetId === null) {
        targetId = ret;
        for (const [kind, d] of seen.splice(0)) if (mine(d)) handle(kind, d);
      }
      outcome = waitUntil === 'none' ? 'none' : await done;
    } finally {
      clearTimeout(timer);
      clearInterval(poll);
      for (const [ev, fn] of listeners) ev.removeListener(fn);
    }

    if (waitUntil === 'settle' && outcome !== 'error' && outcome !== 'closed') {
      // Don't hold the reply for the quiet window: arm the page to watch for changes, and settle
      // before the next action on it (settlePending / callDom), crediting the time in between.
      this.pendingSettle.delete(targetId);
      const armed = await this.callDom(targetId, 'armSettle', LOAD_SETTLE, { timeoutMs: 3000 }).catch(() => null);
      if (armed) this.pendingSettle.add(targetId);
    }
    return { outcome, domReady, tabId: targetId, error: navError };
  }

  /**
   * Back/forward through the page's own history. chrome.tabs.goBack() honors Chrome's history
   * intervention, which skips entries created without a user gesture - i.e. every page an agent
   * opened - and fails with "Cannot find a next page in history".
   */
  async historyGo(tabId, direction) {
    const back = direction === 'back';
    let res;
    try {
      [res] = await chrome.scripting.executeScript({
        target: { tabId },
        func: (goBack) => {
          const nav = window.navigation;
          if (nav && !(goBack ? nav.canGoBack : nav.canGoForward)) return false;
          goBack ? history.back() : history.forward();
          return true;
        },
        args: [back],
      });
    } catch {
      // Restricted page (chrome://, web store): only the tabs API can do it.
      return back ? chrome.tabs.goBack(tabId) : chrome.tabs.goForward(tabId);
    }
    if (res?.result === false) throw new Error(`No ${back ? 'previous' : 'next'} page in this tab's history.`);
  }

  /**
   * One round trip: perform the action in-page, then settle in-page (DOM quiet + network idle).
   * If the action started a top-frame navigation (link click, form submit), wait for that load.
   */
  runAction(tabId, method, args, { settle = true } = {}) {
    return this.act(
      tabId,
      () =>
        this.callDom(tabId, method, settle ? { ...args, __settle: ACTION_SETTLE } : args, {
          timeoutMs: 8000 + (settle ? ACTION_SETTLE.max_ms : 0),
        }),
      { settle }
    );
  }

  /**
   * Trusted (CDP) input with the same navigation handling as DOM actions. The debugger is
   * attached before any coordinates are measured: in branded Chrome the "being debugged" bar
   * can resize the viewport, which would move the target after we measured it.
   */
  trustedAction(tabId, perform, { settle = true } = {}) {
    return this.act(
      tabId,
      // Chrome doesn't deliver real input to a hidden tab (the command just hangs), so the tab
      // is shown for the duration.
      () => this.withForeground(tabId, async () => {
        this.cdp.hold(tabId);
        const fresh = await this.cdp.ensureAttached(tabId);
        if (fresh) await this.waitViewportStable(tabId);
        try {
          const res = await perform();
          if (settle) {
            const st = await this.callDom(tabId, 'settle', ACTION_SETTLE).catch(() => null);
            if (st && res && typeof res === 'object') res.settledMs = st.waitedMs;
          }
          return res;
        } finally {
          this.cdp.touch(tabId);
        }
      }),
      { settle }
    );
  }

  /**
   * Run fn with tabId as the visible tab of its window, for work Chrome only does on visible
   * tabs (real input, captureVisibleTab). Afterwards, give the window back to the tab the user
   * had in front, unless they switched tabs meanwhile. Nested calls (a batch of trusted steps)
   * switch once.
   */
  async withForeground(tabId, fn) {
    this.foreground ??= new Map(); // tabId -> nesting depth
    const depth = this.foreground.get(tabId) || 0;
    if (depth > 0) {
      this.foreground.set(tabId, depth + 1);
      try {
        return await fn();
      } finally {
        this.foreground.set(tabId, this.foreground.get(tabId) - 1);
      }
    }
    const tab = await chrome.tabs.get(tabId);
    let restoreTabId = null;
    if (!tab.active) {
      const [shown] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
      restoreTabId = shown?.id ?? null;
      await chrome.tabs.update(tabId, { active: true });
      await sleep(120); // let the newly shown tab paint
    }
    this.foreground.set(tabId, 1);
    try {
      return await fn();
    } finally {
      this.foreground.delete(tabId);
      if (restoreTabId != null) {
        const now = await chrome.tabs.get(tabId).catch(() => null);
        if (now?.active) await chrome.tabs.update(restoreTabId, { active: true }).catch(() => {});
      }
    }
  }

  /** After a fresh debugger attach, wait (<=120ms) until the viewport height stops changing. */
  async waitViewportStable(tabId) {
    let prev = await this.callDom(tabId, 'viewportInfo', {}).catch(() => null);
    for (let i = 0; i < 6 && prev; i++) {
      await sleep(20);
      const cur = await this.callDom(tabId, 'viewportInfo', {}).catch(() => null);
      if (cur && cur.height === prev.height && i >= 1) return;
      prev = cur;
    }
  }

  async act(tabId, perform, { settle = true } = {}) {
    let navStarted = false;
    let onNav;
    const navigation = new Promise((r) => (onNav = r));
    const onBefore = (d) => {
      if (d.tabId === tabId && d.frameId === 0) {
        navStarted = true;
        onNav({ navigated: true });
      }
    };
    chrome.webNavigation.onBeforeNavigate.addListener(onBefore);
    let result;
    try {
      try {
        // If the page unloads, Chrome never settles the in-page promise: stop waiting on it as
        // soon as the navigation starts instead of sitting out the DOM-call timeout.
        result = await Promise.race([perform(), navigation]);
      } catch (err) {
        // The page unloaded under us: that's the action working, not failing.
        if (!navStarted) throw err;
        result = { navigated: true };
      }
    } finally {
      chrome.webNavigation.onBeforeNavigate.removeListener(onBefore);
    }
    if (navStarted && settle) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (tab && tab.status !== 'complete') {
        await this.waitForNavigation(tabId, () => {}, { waitUntil: 'settle', timeoutMs: 15000, alreadyStarted: true });
      } else {
        await this.callDom(tabId, 'settle', LOAD_SETTLE).catch(() => {});
      }
      const after = await chrome.tabs.get(tabId).catch(() => null);
      this.snapshotCache.delete(tabId);
      result = { ...(result || {}), navigated: true, url: after?.url || '', title: after?.title || '' };
    }
    return result;
  }

  /** Settle the page load a tab still owes before a tool acts on it (see waitForNavigation). */
  async settlePending(tabId) {
    const tab = await this.resolveTab(tabId).catch(() => null);
    if (!tab || !this.pendingSettle.has(tab.id)) return;
    // callDom sees the pending flag and settles (crediting the elapsed time) before this no-op read.
    await this.callDom(tab.id, 'viewportInfo', {}).catch(() => {});
  }

  async execute({ sessionId, tool, args = {} }) {
    let result;
    try {
      result = await this._execute({ sessionId, tool, args });
    } catch (err) {
      const raw = err?.message || String(err);
      // Only on failure: the tab's address tells some of Chrome's errors apart (a blank tab).
      const tabUrl = /^Cannot access contents/.test(raw) ? await this._tabUrl(args.tab_id) : undefined;
      const said = explainChromeError(raw, tool, args, tabUrl);
      const notes = this._takeDialogNotes(args.tab_id ?? null);
      if (said === err?.message && !notes.length) throw err;
      throw Object.assign(new Error([said, ...notes].join(' ')), { btTimeout: err?.btTimeout, btDialog: err?.btDialog });
    }
    // Dialogs the page showed during this call (batch steps report their own).
    if (result && typeof result === 'object' && !Array.isArray(result) && tool !== 'batch_actions') {
      const notes = this._takeDialogNotes(result.tabId ?? args.tab_id ?? null);
      if (notes.length) result.dialogs = notes;
    }
    return result;
  }

  async _execute({ sessionId, tool, args = {} }) {
    if (this.pendingSettle.size && !NO_SETTLE_TOOLS.has(tool)) await this.settlePending(args.tab_id);
    const settings = this.getSettings();
    const highlight = settings?.showActionHighlights !== false;
    const banner = settings?.showActiveBanner !== false;

    switch (tool) {
      case 'tabs_list': {
        const allTabs = await chrome.tabs.query({});
        const sessGroup = this.sessionGroups.get(sessionId)?.groupId ?? null;
        // A blocked site's title is its content ("Inbox (3)"): only its URL is listed, to tell tabs apart.
        let tabs = allTabs.map((t) => ({
          id: t.id,
          windowId: t.windowId,
          active: t.active,
          title: this._blocked(t.url) ? '' : t.title || '',
          ...(this._blocked(t.url) ? { blocked: true } : {}),
          url: t.url || '',
          status: t.status || '',
          groupId: t.groupId,
          inSessionGroup: sessGroup !== null && t.groupId === sessGroup,
        }));
        if (args.session_only && sessGroup !== null) {
          tabs = tabs.filter((t) => t.inSessionGroup);
        }
        return {
          sessionGroupId: sessGroup,
          count: tabs.length,
          tabs,
        };
      }

      case 'tab_create': {
        const url = args.url ? normalizeUrl(args.url) : 'about:blank';
        const waitLoad = args.wait_for_load !== false && url !== 'about:blank';
        let tab;
        const create = async () => {
          tab = await chrome.tabs.create({ url, active: args.active !== false });
          return tab.id;
        };
        let problem = {};
        if (waitLoad) {
          // Group the tab while it loads instead of after.
          const nav = await this.waitForNavigation(
            null,
            async () => {
              const id = await create();
              this.ensureSessionGroup(sessionId, id).catch(() => {});
              return id;
            },
            { waitUntil: 'settle', timeoutMs: 15000 }
          );
          // The tab exists either way, so a page that didn't load is reported, not thrown.
          problem = navigationProblem(nav, args.url, 15000);
        } else {
          await create();
        }
        const groupId = await this.ensureSessionGroup(sessionId, tab.id);
        const updated = await chrome.tabs.get(tab.id);
        const landed = this._landedOnBlocked(updated, { windowId: updated.windowId, groupId });
        if (landed) return landed;
        return {
          tabId: updated.id,
          windowId: updated.windowId,
          groupId,
          title: updated.title || '',
          url: updated.url || url,
          ...(problem.error ? { loadError: problem.error } : {}),
          ...(problem.note ? { note: problem.note } : {}),
        };
      }

      case 'tab_close': {
        const ids = Array.isArray(args.tab_ids) ? args.tab_ids : [];
        if (ids.length === 0) throw new Error('tab_ids must be a non-empty array');
        await chrome.tabs.remove(ids);
        for (const id of ids) this.snapshotCache.delete(id);
        return { closed: ids };
      }

      case 'tab_focus': {
        const tab = await this.resolveTab(args.tab_id);
        await chrome.tabs.update(tab.id, { active: true });
        if (args.focus_window) {
          await chrome.windows.update(tab.windowId, { focused: true });
        }
        return { focused: tab.id, url: tab.url, ...(this._blocked(tab.url) ? { blocked: true } : { title: tab.title }) };
      }

      case 'navigate': {
        const tab = await this.resolveTab(args.tab_id);
        const target = String(args.url || '').trim();
        if (!target) throw new Error('url is required');

        const trigger = () =>
          target === 'back' || target === 'forward'
            ? this.historyGo(tab.id, target)
            : target === 'reload'
              ? chrome.tabs.reload(tab.id)
              : chrome.tabs.update(tab.id, { url: normalizeUrl(target) });

        // The old document's injected scripts die with it.
        this.injectedTabs.delete(tab.id);
        this.monitoredTabs.delete(tab.id);
        const timeoutMs = args.timeout_ms || 15000;
        const nav = await this.waitForNavigation(tab.id, trigger, {
          waitUntil: args.wait_until || 'settle',
          timeoutMs,
        });

        // Clear cached snapshot on navigation so next read returns fresh state
        this.snapshotCache.delete(tab.id);
        const problem = navigationProblem(nav, target, timeoutMs);
        if (problem.error) throw new Error(problem.error);
        const updated = await chrome.tabs.get(tab.id);
        const landed = this._landedOnBlocked(updated, { status: updated.status || '' });
        if (landed) return landed;
        return {
          tabId: updated.id,
          url: updated.url || '',
          title: updated.title || '',
          status: updated.status || '',
          ...(problem.note ? { note: problem.note } : {}),
        };
      }

      case 'read_page': {
        const tab = await this.resolveTab(args.tab_id);
        const mode = args.mode || 'interactive';
        const maxTokens = args.max_tokens || 3500;
        const raw = await this.callDom(tab.id, 'captureSnapshot', {
          mode,
          viewport_only: !!args.viewport_only,
          selector: args.selector || '',
          ref: args.ref || '',
        });

        const prev = this.snapshotCache.get(tab.id);
        this.snapshotCache.set(tab.id, raw);

        if (args.diff) {
          const d = diffSnapshots(prev, raw, { maxTokens });
          return {
            tabId: tab.id,
            isDiff: d.isDiff,
            tokens: d.tokens,
            savedTokens: d.savedTokens,
            savedPercent: d.savedPercent,
            text: d.text,
          };
        }

        const full = formatFullSnapshot(raw, { maxTokens });
        return {
          tabId: tab.id,
          isDiff: false,
          tokens: full.tokens,
          savedTokens: 0,
          savedPercent: 0,
          text: full.text,
        };
      }

      case 'read_tabs_batch': {
        const tabIds = Array.isArray(args.tab_ids) ? args.tab_ids : [];
        if (tabIds.length === 0) throw new Error('tab_ids must be a non-empty array');
        const format = args.format || 'text';
        const maxTokensPerTab = args.max_tokens_per_tab || 1500;

        const results = await Promise.allSettled(
          tabIds.map(async (id) => {
            const blocked = this._blocked((await chrome.tabs.get(id)).url);
            if (blocked) throw new Error(blocked);
            if (format === 'interactive') {
              const raw = await this.callDom(id, 'captureSnapshot', { mode: 'interactive' });
              this.snapshotCache.set(id, raw);
              const formatted = formatFullSnapshot(raw, { maxTokens: maxTokensPerTab });
              return { tabId: id, url: raw.url, title: raw.title, text: formatted.text };
            }
            const extracted = await this.callDom(id, 'extractText', {
              max_chars: maxTokensPerTab * 4,
            });
            return { tabId: id, url: extracted.url, title: extracted.title, text: extracted.text };
          })
        );

        const sections = results.map((r, i) => {
          const id = tabIds[i];
          if (r.status === 'fulfilled') {
            return `=== TAB ${id}: ${r.value.title} ===\n${r.value.text}`;
          }
          return `=== TAB ${id}: ERROR ===\n${r.reason?.message || String(r.reason)}`;
        });

        return {
          count: tabIds.length,
          text: sections.join('\n\n'),
        };
      }

      case 'extract_text': {
        const tab = await this.resolveTab(args.tab_id);
        return this.callDom(tab.id, 'extractText', {
          selector: args.selector || '',
          max_chars: args.max_chars || 16000,
        });
      }

      case 'find_elements': {
        const tab = await this.resolveTab(args.tab_id);
        return this.callDom(tab.id, 'findElements', {
          query: args.query || '',
          selector: args.selector || '',
          role: args.role || '',
          limit: args.limit || 15,
        });
      }

      case 'click': {
        const tab = await this.resolveTab(args.tab_id);
        const settle = args.wait_settle !== false && !args.hover_only;
        if (args.trusted) {
          return this.trustedAction(
            tab.id,
            async () => {
              const t = await this.callDom(tab.id, 'getTargetCoordinates', pickTarget(args, true));
              await this.cdp.trustedClick(tab.id, t.x, t.y, {
                button: args.button || 'left',
                clickCount: args.click_count || 1,
                hoverOnly: !!args.hover_only,
              });
              return { clicked: !args.hover_only, trusted: true, x: t.x, y: t.y, name: t.name, matched: t.matched, ambiguous: t.ambiguous };
            },
            { settle }
          );
        }
        return this.runAction(tab.id, 'performClick', { ...args, highlight, banner }, { settle });
      }

      case 'type_text': {
        const tab = await this.resolveTab(args.tab_id);
        if (args.trusted) {
          const text = String(args.text ?? '');
          return this.trustedAction(
            tab.id,
            async () => {
              let target = null;
              if (hasTarget(args)) {
                // A real click gives rich editors (Lexical, ProseMirror, Draft) genuine focus and a caret.
                target = await this.callDom(tab.id, 'getTargetCoordinates', pickTarget(args));
                await this.cdp.trustedClick(tab.id, target.x, target.y);
              }
              if (args.clear !== false) {
                const sel = await this.callDom(tab.id, 'selectFocusedContents', {});
                if (sel.hadContent) await this.cdp.trustedKey(tab.id, 'Backspace');
              }
              await this.cdp.trustedType(tab.id, text);
              const { secret } = await this.callDom(tab.id, 'focusedIsSecret', {}).catch(() => ({ secret: false }));
              if (args.press_enter) await this.cdp.trustedKey(tab.id, 'Enter');
              return {
                typed: true,
                trusted: true,
                ...(secret ? { secret: true } : {}),
                length: text.length,
                pressedEnter: !!args.press_enter,
                name: target?.name,
                matched: target?.matched,
                ambiguous: target?.ambiguous,
              };
            },
            // Typing alone returns immediately; Enter usually submits, so that path settles.
            { settle: !!args.press_enter }
          );
        }
        // Plain typing returns immediately; Enter usually submits, so that path settles.
        return this.runAction(tab.id, 'performType', { ...args, highlight, banner }, { settle: !!args.press_enter });
      }

      case 'press_key': {
        const tab = await this.resolveTab(args.tab_id);
        if (args.trusted) {
          const times = Math.max(1, Math.min(100, Number(args.repeat) || 1));
          return this.trustedAction(tab.id, async () => {
            const focus = hasTarget(args) ? await this.callDom(tab.id, 'focusTarget', pickTarget(args)) : null;
            for (let i = 0; i < times; i++) await this.cdp.trustedKey(tab.id, args.key);
            return { pressed: args.key, trusted: true, repeat: times, matched: focus?.matched };
          });
        }
        return this.runAction(tab.id, 'performPressKey', args);
      }

      case 'scroll': {
        const tab = await this.resolveTab(args.tab_id);
        // Settling lets infinite-scroll / lazy content render before the agent reads again.
        return this.runAction(tab.id, 'performScroll', args);
      }

      case 'drag': {
        const tab = await this.resolveTab(args.tab_id);
        const from = { ref: args.from_ref, selector: args.from_selector, target_text: args.from_text, x: args.from_x, y: args.from_y };
        const to = { ref: args.to_ref, selector: args.to_selector, target_text: args.to_text, x: args.to_x, y: args.to_y };
        if (args.trusted) {
          return this.trustedAction(tab.id, async () => {
            const a = await this.callDom(tab.id, 'getTargetCoordinates', from);
            const b = await this.callDom(tab.id, 'getTargetCoordinates', to);
            await this.cdp.trustedDrag(tab.id, a, b);
            return { dragged: true, trusted: true, from: { x: a.x, y: a.y }, to: { x: b.x, y: b.y } };
          });
        }
        return this.runAction(tab.id, 'performDrag', { from, to, highlight, banner });
      }

      case 'upload_file': {
        const tab = await this.resolveTab(args.tab_id);
        const files = Array.isArray(args.files) ? [...args.files] : [];
        if (args.screenshot_id) files.push(await this.media.screenshotAsFile(args.screenshot_id, args.filename));
        if (files.length === 0) throw new Error('Provide paths (local files) or screenshot_id');
        return this.runAction(tab.id, 'performUpload', {
          ref: args.ref,
          selector: args.selector,
          target_text: args.target_text,
          target_role: args.target_role,
          x: args.x,
          y: args.y,
          files,
          highlight,
          banner,
        });
      }

      case 'select_option': {
        const tab = await this.resolveTab(args.tab_id);
        return this.runAction(tab.id, 'performSelect', { ...args, highlight, banner });
      }

      case 'wait_for': {
        const tab = await this.resolveTab(args.tab_id);
        const timeoutMs = args.timeout_ms || 10000;
        const started = Date.now();
        const deadline = started + timeoutMs;

        if (args.ms && !args.selector && !args.text && !args.url_contains) {
          const ms = Math.max(0, Math.min(30000, Number(args.ms)));
          await sleep(ms);
          return { waited: true, waitedMs: ms };
        }

        if (args.url_contains) {
          while (Date.now() < deadline) {
            const cur = await chrome.tabs.get(tab.id);
            if ((cur.url || '').includes(args.url_contains)) {
              return { matched: true, url: cur.url, waitedMs: Date.now() - started };
            }
            await sleep(100);
          }
          throw new Error(`Timed out waiting for URL to contain "${args.url_contains}"`);
        }

        const state = args.state || (args.selector || args.text ? 'visible' : 'idle');
        if (state === 'idle' && !args.selector && !args.text) {
          const st = await this.callDom(
            tab.id,
            'settle',
            { quiet_ms: 150, max_ms: Math.min(timeoutMs, 10000) },
            { timeoutMs: Math.min(timeoutMs, 10000) + 1500 }
          );
          return { settled: !st.capped, waitedMs: st.waitedMs };
        }

        // Navigation-resilient polling from the Service Worker (survives full POST/redirect navigations!)
        while (Date.now() < deadline) {
          try {
            const matched = await this.callDom(
              tab.id,
              'checkConditionOnce',
              { selector: args.selector || '', text: args.text || '', state },
              { timeoutMs: 1500 }
            );
            if (matched) {
              return { matched: true, waitedMs: Date.now() - started };
            }
          } catch {
            // Tab is mid-navigation or recreating execution context; keep polling cleanly
          }
          await sleep(120);
        }
        throw new Error(`Timed out after ${timeoutMs}ms waiting for ${args.selector || args.text} (${state})`);
      }

      case 'batch_actions': {
        const tab = await this.resolveTab(args.tab_id);
        const actions = Array.isArray(args.actions) ? args.actions : [];
        if (actions.length === 0) throw new Error('actions must be a non-empty array');
        const stopOnError = args.stop_on_error !== false;
        const stepResults = [];

        const TRUSTABLE = new Set(['click', 'hover', 'type', 'press_key', 'drag']);
        const STEP_TOOLS = {
          click: 'click',
          hover: 'click',
          type: 'type_text',
          press_key: 'press_key',
          select: 'select_option',
          scroll: 'scroll',
          drag: 'drag',
          wait_for: 'wait_for',
          wait: 'wait_for',
          navigate: 'navigate',
        };
        const runSteps = async () => {
          for (let i = 0; i < actions.length; i++) {
            const step = actions[i];
            const started = Date.now();
            try {
              const tool = STEP_TOOLS[step.action];
              if (!tool) throw new Error(`Unsupported batch action: ${step.action}`);
              // An earlier step can leave the allowed site (a link, a redirect): don't act on a
              // page the user blocked. Navigating away from one is fine, as at the top level.
              if (tool !== 'navigate') {
                const blocked = this._blocked((await chrome.tabs.get(tab.id)).url);
                if (blocked) throw new Error(blocked);
              }
              // A batch-level trusted flag applies to every step that supports it, unless the step overrides.
              const stepArgs = { ...(args.trusted && TRUSTABLE.has(step.action) ? { trusted: true } : {}), ...step, tab_id: tab.id };
              if (step.action === 'hover') stepArgs.hover_only = true;
              const res = await this.execute({ sessionId, tool, args: stepArgs });
              this.afterAction(tool, tab.id, res);
              stepResults.push({ step: i, action: step.action, ok: true, durationMs: Date.now() - started, result: res });
            } catch (err) {
              stepResults.push({
                step: i,
                action: step.action,
                ok: false,
                durationMs: Date.now() - started,
                error: err.message || String(err),
              });
              if (stopOnError) break;
            }
          }
        };
        // With trusted steps, show the tab once for the whole batch instead of once per step.
        const anyTrusted = actions.some((s) => (s.trusted ?? args.trusted) && TRUSTABLE.has(s.action));
        if (anyTrusted) await this.withForeground(tab.id, runSteps);
        else await runSteps();

        const returnSnap = args.return_snapshot || 'diff';
        let snapshotInfo = null;
        const endTab = await chrome.tabs.get(tab.id).catch(() => null);
        const endBlocked = endTab ? this._blocked(endTab.url) : '';
        if (endBlocked) {
          snapshotInfo = { text: `The tab is now on ${endTab.url}. ${endBlocked}` };
        } else if (returnSnap !== 'none') {
          try {
            snapshotInfo = await this.execute({
              sessionId,
              tool: 'read_page',
              args: { tab_id: tab.id, diff: returnSnap === 'diff', mode: 'interactive' },
            });
          } catch {
            // ignore snapshot error if tab closed/restricted
          }
        }

        const succeeded = stepResults.filter((s) => s.ok).length;
        const summaryLines = [
          `BATCH: ${succeeded}/${actions.length} steps succeeded`,
          ...stepResults.map((s) => {
            const r = s.result || {};
            const extra = [
              r.matched ? `matched "${r.matched}"${r.ambiguous ? ` (1 of ${r.ambiguous} equal matches; use a ref to pick another)` : ''}` : '',
              r.navigated ? `navigated to ${r.url}` : '',
              r.trusted ? 'trusted' : '',
              ...(r.dialogs || []),
            ].filter(Boolean);
            return `  [${s.step}] ${s.action}: ${s.ok ? 'OK' : 'FAIL (' + s.error + ')'}${extra.length ? ', ' + extra.join(', ') : ''} (${s.durationMs}ms)`;
          }),
        ];
        if (snapshotInfo?.text) {
          summaryLines.push('', snapshotInfo.text);
        }

        const secretSteps = stepResults.filter((s) => s.result?.secret).map((s) => s.step);
        return {
          completedSteps: succeeded,
          totalSteps: actions.length,
          ...(secretSteps.length ? { secretSteps } : {}),
          savedTokens: snapshotInfo?.savedTokens || 0,
          savedPercent: snapshotInfo?.savedPercent || 0,
          text: summaryLines.join('\n'),
        };
      }

      case 'screenshot': {
        const target = await this.resolveTab(args.tab_id);
        // Chrome can only capture the visible tab: show a background tab just for the capture.
        return this.withForeground(target.id, async () => {
          const tab = await chrome.tabs.get(target.id);

          let somMeta = null;
          try {
            if (args.annotate) {
              somMeta = await this.callDom(tab.id, 'showSoMOverlay', {});
            }
            const viewport = somMeta || (await this.callDom(tab.id, 'viewportInfo', {}).catch(() => null));
            const format = args.format === 'png' ? 'png' : 'jpeg';
            const quality = Math.max(30, Math.min(100, args.quality || 75));
            const shot = await this.media.screenshot(tab, { format, quality, viewport, region: args.region });
            return { tabId: tab.id, ...shot, legend: somMeta?.legend || '' };
          } finally {
            if (args.annotate) {
              await this.callDom(tab.id, 'hideSoMOverlay', {}).catch(() => {});
            }
          }
        });
      }

      case 'history_search':
        return historySearch(args);

      case 'bookmarks_search':
        return bookmarksSearch(args);

      case 'downloads':
        if ((args.action || 'list') === 'wait') return downloadsWait(args);
        return downloadsList(args);

      case 'record_gif': {
        const action = args.action || 'status';
        if (action === 'start') {
          const tab = await this.resolveTab(args.tab_id);
          return this.media.gifStart(tab, { maxWidth: args.max_width || 800 });
        }
        if (action === 'stop') return this.media.gifStop();
        if (action === 'clear') return this.media.gifClear();
        if (action === 'export') return this.media.gifExport();
        return this.media.gifStatus();
      }

      case 'handle_dialog': {
        const tab = await this.resolveTab(args.tab_id);
        await this.assertScriptable(tab, 'handle_dialog');
        await this.assertNoOpenDialog(tab.id);
        const accept = args.accept !== false;
        await this.callDom(tab.id, 'setDialogPlan', { accept, prompt_text: args.prompt_text });
        const answer = accept ? (args.prompt_text !== undefined ? `OK with the text ${JSON.stringify(String(args.prompt_text))}` : 'OK') : 'Cancel';
        return {
          tabId: tab.id,
          armed: true,
          note: `The next dialog this page shows in the next 60 s will be answered ${answer}. Now do the action that opens it.`,
        };
      }

      case 'execute_js': {
        const tab = await this.resolveTab(args.tab_id);
        await this.assertScriptable(tab, 'execute_js');
        // Dialogs this code opens are the agent's: the engine answers them while it runs.
        await this.callDom(tab.id, 'holdDialogs', { ms: 120000 });
        const release = () => this.callDom(tab.id, 'holdDialogs', { ms: 0 }).catch(() => {});
        const [res] = await this._unlessDialog(tab.id, chrome.scripting.executeScript({
          target: { tabId: tab.id },
          world: 'MAIN',
          func: async (codeStr) => {
            try {
              // Compile as an expression first, falling back to a function body. Compiling
              // runs nothing, so the code executes exactly once whichever form parses.
              let fn;
              try {
                fn = new Function(`return (async () => (${codeStr}))();`);
              } catch (err) {
                // The page's Content-Security-Policy forbids compiling strings here.
                if (err instanceof EvalError || /Content Security Policy/i.test(err?.message || '')) return { ok: false, csp: true };
                if (!(err instanceof SyntaxError)) throw err;
                try {
                  fn = new Function(`return (async () => { ${codeStr}\n})();`);
                } catch (bodyErr) {
                  return {
                    ok: false,
                    error: `The code didn't run: JavaScript syntax error, ${bodyErr.message}. execute_js runs an expression, or the body of an async function (use return to give back a value).`,
                  };
                }
              }
              let val;
              try {
                val = await fn();
              } catch (err) {
                // Only the page's own frames: the rest are this wrapper's, and mean nothing to the agent.
                const where = String(err?.stack || '')
                  .split('\n')
                  .slice(1)
                  .filter((l) => /\((https?|file):|at (https?|file):/.test(l))
                  .slice(0, 5);
                const what = err instanceof Error ? `${err.name}: ${err.message}` : `the value ${JSON.stringify(err) ?? String(err)}`;
                return { ok: false, error: [`The code threw ${what}`, ...where].join('\n') };
              }
              if (val === undefined) return { ok: true, value: null };
              let json;
              let why = '';
              try {
                json = JSON.stringify(val);
              } catch (err) {
                why = err?.message || String(err);
              }
              if (json === undefined) {
                // The code ran (so don't report a failure the agent might retry): only its result can't be sent.
                const kind = val === null ? 'null' : typeof val === 'object' ? val.constructor?.name || 'object' : typeof val;
                return {
                  ok: true,
                  value: null,
                  note: `The code ran, but its result (a ${kind}) can't be sent as JSON${why ? `: ${why.split('\n')[0]}` : ''}. Return plain data instead (strings, numbers, booleans, arrays, plain objects).`,
                };
              }
              return { ok: true, value: JSON.parse(json) };
            } catch (err) {
              return { ok: false, error: err?.message || String(err) };
            }
          },
          args: [args.code],
        }))
          .then(async ([r]) => (r?.result?.csp ? [{ result: await this.evalWithDebugger(tab.id, args.code) }] : [r]))
          .finally(release);
        const out = res?.result;
        if (!out?.ok) throw new Error(out?.error || 'JavaScript execution failed');
        return out.note ? { value: out.value, note: out.note } : { value: out.value };
      }

      case 'inspect_console': {
        const tab = await this.ensureInjected(args.tab_id, { monitor: true });
        await this.assertNoOpenDialog(tab.id);
        const [res] = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          world: 'MAIN',
          func: (opts) => window.__BT_MONITOR__?.getConsole(opts) || { total: 0, entries: [] },
          args: [args],
        });
        return res?.result || { total: 0, entries: [] };
      }

      case 'inspect_network': {
        const tab = await this.ensureInjected(args.tab_id, { monitor: true });
        await this.assertNoOpenDialog(tab.id);
        const [res] = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          world: 'MAIN',
          func: (opts) => window.__BT_MONITOR__?.getNetwork(opts) || { total: 0, entries: [] },
          args: [args],
        });
        return res?.result || { total: 0, entries: [] };
      }

      case 'resize_window': {
        const tab = await this.resolveTab(args.tab_id);
        const preset = args.preset ? VIEWPORT_PRESETS[args.preset] : null;
        const width = args.width || preset?.width;
        const height = args.height || preset?.height;
        if (!width || !height) {
          throw new Error('Provide either preset (mobile/tablet/desktop/wide) or width & height');
        }
        const win = await chrome.windows.update(tab.windowId, {
          state: 'normal',
          width: Math.round(width),
          height: Math.round(height),
        });
        return { windowId: win.id, width: win.width, height: win.height };
      }

      case 'cdp_command': {
        const tab = await this.resolveTab(args.tab_id);
        const result = await this.cdp.sendCommand(tab.id, args.method, args.params || {}, { sticky: !args.detach_after });
        if (args.detach_after) {
          await this.cdp.detach(tab.id);
        }
        return { method: args.method, result: result ?? {} };
      }

      default:
        throw new Error(`Unknown tool: ${tool}`);
    }
  }
}

import { DEFAULT_SETTINGS, PERMISSION_MODES, SETTINGS_VERSION } from '../shared/constants.js';
import { appAccessError, evaluatePermission, extractHostname, OPTIONAL_PERMISSION_FOR, TABLESS_TOOLS } from '../shared/permissions.js';
import { BridgeClient } from './bridge-client.js';
import { CdpManager } from './cdp-manager.js';
import { destinationUrls, ToolExecutor } from './tool-executor.js';
import { ActionRecorder, compactArgs } from './recorder.js';
import { MediaManager } from './media.js';
import { classifyToolRisk } from '../shared/permissions.js';

let settings = { ...DEFAULT_SETTINGS };
const pendingApprovals = new Map();
// Actions currently executing, so the UI can show what the agent is doing right now.
const inFlight = new Map(); // seq -> { tool, args, tabId, startedAt, tabTitle, tabUrl, favIconUrl }
let inFlightSeq = 0; // id -> { id, tool, domain, url, args, reason, createdAt, resolve, reject, timer }

const cdp = new CdpManager();
const media = new MediaManager({ cdp });
const recorder = new ActionRecorder();
const executor = new ToolExecutor({
  cdp,
  media,
  getSettings: () => settings,
  afterAction: captureGifFrameAfter,
});

/** While a GIF is recording, grab a frame after each page action (fire-and-forget: never slows the tool). */
function captureGifFrameAfter(tool, tabId, result) {
  if (!media.gif.recording || tabId !== media.gif.tabId) return;
  const risk = classifyToolRisk(tool);
  if (risk !== 'interact' && risk !== 'navigate' && tool !== 'scroll') return;
  let marker = null;
  if (typeof result?.x === 'number' && typeof result?.y === 'number') {
    marker = { x: result.x, y: result.y, label: result.name ? String(result.name).slice(0, 30) : tool };
  } else if (result?.to && typeof result.to.x === 'number') {
    marker = { x: result.to.x, y: result.to.y, label: 'drop' };
  }
  chrome.tabs
    .get(tabId)
    .then((tab) => media.gifCaptureFrame(tab, marker))
    .catch(() => {});
}

const bridge = new BridgeClient({
  onToolRequest: handleToolRequest,
  onStateChange: (state) => {
    rememberApps(state.apps);
    updateBadge();
    broadcastUiState();
  },
});

/** Keep every app that connects in the side panel's list, so it can be turned off even while it's away. */
function rememberApps(names = []) {
  const known = settings.knownApps || [];
  const fresh = names.filter((n) => !known.includes(n));
  if (fresh.length) saveSettings({ knownApps: [...known, ...fresh] }).catch(() => {});
}

async function loadSettings() {
  const stored = await chrome.storage.local.get('agSettings');
  if (stored?.agSettings) {
    settings = { ...DEFAULT_SETTINGS, ...stored.agSettings };
    // Upgrade v1 installs to autonomous Autopilot mode seamlessly
    if (!stored.agSettings.settingsVersion || stored.agSettings.settingsVersion < SETTINGS_VERSION) {
      settings.settingsVersion = SETTINGS_VERSION;
      settings.permissionMode = PERMISSION_MODES.AUTOPILOT;
      settings.showActiveBanner = true;
      await chrome.storage.local.set({ agSettings: settings });
    }
  }
  bridge.configure(settings);
  updateBadge();
}

async function saveSettings(patch) {
  settings = { ...settings, ...patch };
  await chrome.storage.local.set({ agSettings: settings });
  bridge.configure(settings);
  updateBadge();
  broadcastUiState();
  return settings;
}

function updateBadge() {
  if (pendingApprovals.size > 0) {
    chrome.action.setBadgeText({ text: '?' });
    chrome.action.setBadgeBackgroundColor({ color: '#f59e0b' });
    return;
  }
  if (settings.paused) {
    chrome.action.setBadgeText({ text: 'II' });
    chrome.action.setBadgeBackgroundColor({ color: '#ef4444' });
    return;
  }
  const st = bridge.getState();
  if (st.connected) {
    chrome.action.setBadgeText({ text: 'ON' });
    chrome.action.setBadgeBackgroundColor({ color: '#4f8cff' });
  } else {
    chrome.action.setBadgeText({ text: '' });
  }
}

async function getUiSnapshotAsync() {
  const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
  return {
    bridge: bridge.getState(),
    settings,
    recorder: recorder.getSummary(),
    activeTab: activeTab
      ? {
          id: activeTab.id,
          title: activeTab.title || '',
          url: activeTab.url || '',
          domain: extractHostname(activeTab.url || ''),
          favIconUrl: activeTab.favIconUrl || '',
        }
      : null,
    current: Array.from(inFlight.values()).at(-1) || null,
    gif: media.gifStatus(),
    pendingApprovals: Array.from(pendingApprovals.values()).map((a) => ({
      id: a.id,
      tool: a.tool,
      domain: a.domain,
      url: a.url,
      reason: a.reason,
      grant: a.grant || null,
      alwaysAsk: !!a.alwaysAsk,
      summary: summarizeArgs(a.tool, a.args),
      args: compactArgs(a.args),
      createdAt: a.createdAt,
    })),
    attachedCdpTabs: Array.from(cdp.attachedTabs),
  };
}

function broadcastUiState() {
  getUiSnapshotAsync()
    .then((payload) => chrome.runtime.sendMessage({ type: 'bt_state_update', payload }).catch(() => {}))
    .catch(() => {});
}

const MASK = '••••••';

/** The call's args as the log keeps them: secret-field text (the result says which) masked. */
function maskSecretText(tool, args, result) {
  if (tool === 'type_text' && result?.secret) return { ...args, text: MASK };
  if (tool === 'batch_actions' && result?.secretSteps?.length && Array.isArray(args?.actions)) {
    const secret = new Set(result.secretSteps);
    return { ...args, actions: args.actions.map((s, i) => (secret.has(i) ? { ...s, text: MASK } : s)) };
  }
  return args;
}

function summarizeArgs(tool, args = {}) {
  if (tool === 'navigate') return `navigate -> ${args.url || ''}`;
  if (tool === 'click') return `click ${args.ref || args.selector || (args.target_text ? `"${args.target_text}"` : `(${args.x},${args.y})`)}`;
  if (tool === 'type_text') return `type "${String(args.text || '').slice(0, 28)}" into ${args.ref || args.selector || (args.target_text ? `"${args.target_text}"` : 'active')}`;
  if (tool === 'batch_actions') return `batch (${args.actions?.length || 0} steps)`;
  if (tool === 'read_page') return `read_page (${args.diff ? 'diff' : args.mode || 'interactive'})`;
  if (tool === 'screenshot') return `screenshot${args.annotate ? ' (SoM)' : ''}`;
  if (tool === 'execute_js') return `execute_js (${String(args.code || '').slice(0, 32)}…)`;
  if (tool === 'drag') return `drag ${args.from_ref || args.from_selector || 'point'} → ${args.to_ref || args.to_selector || 'point'}`;
  if (tool === 'upload_file') return `upload ${(args.files || []).map((f) => f.name).join(', ') || args.screenshot_id || ''}`;
  if (tool === 'record_gif') return `record_gif ${args.action || 'status'}`;
  if (tool === 'press_key') return `press ${args.key || ''}${args.repeat > 1 ? ` ×${args.repeat}` : ''}`;
  if (tool === 'cdp_command') return `cdp ${args.method || ''}`;
  if (tool === 'history_search') return `search history for "${args.query || ''}"`;
  if (tool === 'bookmarks_search') return `search bookmarks for "${args.query || ''}"`;
  if (tool === 'downloads') return `downloads ${args.action || 'list'}`;
  return tool;
}

// ---------------------------------------------------------------- approval notifications

const NOTIFY_PREFIX = 'bt-approval:';

/** Is a side panel open in any window? Then the ask is already in front of the user. */
async function sidePanelOpen() {
  try {
    const ctx = await chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL'] });
    return ctx.length > 0;
  } catch {
    return false;
  }
}

/**
 * Without a notification an approval waits silently behind a "?" badge and times out. Show a
 * system notification when no side panel is open. Allow/Deny work straight from it, except for
 * Chrome permission grants, which Chrome only shows in response to a click inside the extension.
 */
async function notifyApproval(item) {
  if (await sidePanelOpen()) return;
  const what = describeForNotification(item);
  chrome.notifications
    ?.create(NOTIFY_PREFIX + item.id, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon-128.png'),
      title: item.grant ? 'The agent needs your permission' : 'The agent is waiting for your OK',
      message: item.grant ? `${what}. Click to open the side panel and allow it.` : what,
      contextMessage: item.domain || '',
      requireInteraction: true,
      priority: 2,
      ...(item.grant ? {} : { buttons: [{ title: 'Allow once' }, { title: 'Deny' }] }),
    })
    .catch(() => {});
}

function describeForNotification(item) {
  const a = item.args || {};
  if (item.tool === 'history_search') return `Search your browsing history for "${String(a.query || '').slice(0, 60)}"`;
  if (item.tool === 'bookmarks_search') return 'Read your bookmarks';
  if (item.tool === 'downloads') return 'See your downloads';
  return `${summarizeArgs(item.tool, a)}`.replace(/^./, (c) => c.toUpperCase());
}

const clearNotification = (id) => chrome.notifications?.clear(NOTIFY_PREFIX + id).catch(() => {});

chrome.notifications?.onButtonClicked.addListener((nid, index) => {
  if (!nid.startsWith(NOTIFY_PREFIX)) return;
  resolveApproval(nid.slice(NOTIFY_PREFIX.length), index === 0 ? 'allow' : 'deny');
});

chrome.notifications?.onClicked.addListener(async (nid) => {
  if (!nid.startsWith(NOTIFY_PREFIX)) return;
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
  if (tab) {
    await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    // A notification click counts as a user action, so Chrome lets the side panel open.
    await chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => chrome.action.openPopup?.().catch(() => {}));
  }
  clearNotification(nid.slice(NOTIFY_PREFIX.length));
});

// Grants go through Chrome's own permission dialog too, so they get longer (still under the
// 45 s MCP call timeout).
const APPROVAL_WAIT_MS = 25000;
const GRANT_WAIT_MS = 40000;

function requestLiveApproval({ tool, domain, url, args, reason, grant = null, alwaysAsk = false }) {
  const id = `appr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingApprovals.delete(id);
      clearNotification(id);
      updateBadge();
      broadcastUiState();
      reject(
        new Error(
          grant || alwaysAsk
            ? `The user didn't respond to the request to ${describeForNotification({ tool, args }).toLowerCase()}. Ask them in chat, then retry.`
            : `The user didn't approve this within ${APPROVAL_WAIT_MS / 1000} s: ${describeForNotification({ tool, args }).toLowerCase()}${domain ? ` on ${domain}` : ''}. ` +
              "Brisktab's settings ask first for this. Ask the user to approve it in the Brisktab side panel, then try again."
        )
      );
    }, grant ? GRANT_WAIT_MS : APPROVAL_WAIT_MS);

    const item = {
      id,
      tool,
      domain,
      url,
      args,
      reason,
      grant,
      alwaysAsk,
      createdAt: Date.now(),
      resolve,
      reject,
      timer,
    };
    pendingApprovals.set(id, item);
    notifyApproval(item);
    updateBadge();
    broadcastUiState();
  });
}

async function resolveApproval(id, decision) {
  const item = pendingApprovals.get(id);
  if (!item) return false;
  clearTimeout(item.timer);
  pendingApprovals.delete(id);
  clearNotification(id);

  if (decision === 'trust_domain' && item.domain && !item.alwaysAsk) {
    const trusted = new Set(settings.trustedDomains || []);
    trusted.add(item.domain);
    await saveSettings({ trustedDomains: Array.from(trusted) });
    item.resolve(true);
  } else if (decision === 'allow') {
    item.resolve(true);
  } else {
    item.reject(
      new Error(
        `The user denied this: ${describeForNotification(item).toLowerCase()}${item.domain ? ` on ${item.domain}` : ''}. Don't retry it; ask the user what they'd like instead.`
      )
    );
  }

  updateBadge();
  broadcastUiState();
  return true;
}

async function handleToolRequest({ sessionId, sessionName = '', tool, args }) {
  if (tool === '__get_settings_summary__') {
    return {
      permissionMode: settings.permissionMode,
      paused: settings.paused,
      pendingApprovals: pendingApprovals.size,
    };
  }
  if (tool === '__reload_extension__') {
    setTimeout(() => chrome.runtime.reload(), 120);
    return { reloading: true };
  }
  const started = Date.now();
  const appBlocked = appAccessError(sessionName, settings);
  if (appBlocked) {
    recorder.record({ tool, summary: summarizeArgs(tool, args), args, ok: false, error: appBlocked, durationMs: 0 });
    broadcastUiState();
    throw new Error(appBlocked);
  }
  let targetUrl = '';
  let tabId = args?.tab_id ?? null;

  // read_tabs_batch reads the tabs it names, not the active one: the executor checks each.
  if ((!TABLESS_TOOLS.has(tool) || tool === 'tab_focus') && tool !== 'read_tabs_batch') {
    try {
      const tab = await executor.resolveTab(args?.tab_id);
      tabId = tab.id;
      targetUrl = tab.url || '';
    } catch {
      // let executor raise clean error
    }
  } else if (tool === 'tab_create' && args?.url) {
    targetUrl = args.url;
  }

  const verdict = evaluatePermission({ tool, url: targetUrl, settings, destinations: destinationUrls(tool, args) });
  // Browser-data tools need an optional Chrome permission the user grants on first use.
  const optionalPermission = OPTIONAL_PERMISSION_FOR[tool];
  const granted = optionalPermission
    ? await chrome.permissions.contains({ permissions: [optionalPermission] }).catch(() => false)
    : true;
  if (!verdict.allow || !granted) {
    if (verdict.allow || verdict.needsApproval) {
      await requestLiveApproval({
        tool,
        domain: verdict.domain,
        url: targetUrl,
        args,
        reason: verdict.reason,
        grant: granted ? null : optionalPermission,
        alwaysAsk: !!verdict.alwaysAsk,
      });
      if (!granted && !(await chrome.permissions.contains({ permissions: [optionalPermission] }).catch(() => false))) {
        throw new Error(`Chrome's "${optionalPermission}" permission was not granted, so ${tool} can't run.`);
      }
    } else {
      recorder.record({
        tool,
        tabId,
        domain: verdict.domain,
        summary: summarizeArgs(tool, args),
        args,
        ok: false,
        error: verdict.reason,
        durationMs: Date.now() - started,
      });
      broadcastUiState();
      throw new Error(verdict.reason);
    }
  }

  const seq = ++inFlightSeq;
  const tabInfo = typeof tabId === 'number' ? await chrome.tabs.get(tabId).catch(() => null) : null;
  inFlight.set(seq, {
    tool,
    args: compactArgs(args),
    tabId,
    startedAt: started,
    tabTitle: tabInfo?.title || '',
    tabUrl: tabInfo?.url || targetUrl,
    favIconUrl: tabInfo?.favIconUrl || '',
  });
  broadcastUiState();
  try {
    const result = await executor.execute({ sessionId, tool, args });
    if (tool !== 'batch_actions' && typeof tabId === 'number') captureGifFrameAfter(tool, tabId, result);
    // Text typed into a password, one-time-code or card field stays out of the log and its exports.
    const logged = maskSecretText(tool, args, result);
    recorder.record({
      tool,
      tabId,
      domain: extractHostname(targetUrl),
      summary: summarizeArgs(tool, logged),
      args: logged,
      ok: true,
      durationMs: Date.now() - started,
      target: typeof result?.name === 'string' ? result.name.slice(0, 60) : '',
      savedTokens: result?.savedTokens || 0,
      savedPercent: result?.savedPercent || 0,
      batchSteps: tool === 'batch_actions' ? args?.actions?.length || 0 : 0,
    });
    return result;
  } catch (err) {
    recorder.record({
      tool,
      tabId,
      domain: extractHostname(targetUrl),
      summary: summarizeArgs(tool, args),
      args,
      ok: false,
      error: err?.message || String(err),
      durationMs: Date.now() - started,
    });
    throw err;
  } finally {
    inFlight.delete(seq);
    broadcastUiState();
  }
}

// MV3 Lifecycle & Alarm keepalive
chrome.runtime.onInstalled.addListener(() => {
  loadSettings().then(() => bridge.start());
});

chrome.runtime.onStartup.addListener(() => {
  loadSettings().then(() => bridge.start());
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'bt-bridge-heartbeat') {
    bridge.onHeartbeatAlarm();
  }
});

// Chrome installs a Web Store update only once the extension stops running, and the heartbeat
// keeps Brisktab running for as long as Chrome is open: without this, updates wait for Chrome to
// restart. Reload into the update once no agent call, approval or GIF recording would be cut off.
chrome.runtime.onUpdateAvailable.addListener(function reloadWhenIdle() {
  if (inFlight.size || pendingApprovals.size || media.gif.recording) setTimeout(reloadWhenIdle, 2000);
  else chrome.runtime.reload();
});

// Keyboard shortcuts (Kill Switch & Side Panel)
chrome.commands.onCommand.addListener(async (command) => {
  if (command === 'toggle-pause') {
    await saveSettings({ paused: !settings.paused });
  } else if (command === 'open-sidepanel') {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (tab?.windowId && chrome.sidePanel?.open) {
      chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
    }
  }
});

// Messages from Popup & Side Panel UI
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    switch (msg?.type) {
      // From the engine in a page (see dom-engine.js): a dialog Brisktab didn't answer opened or closed.
      case 'bt_dialog_opened':
        if (typeof sender?.tab?.id === 'number' && sender.frameId === 0) executor.onDialogOpened(sender.tab.id, msg.dialog);
        sendResponse({ ok: true });
        break;
      case 'bt_dialog_closed':
        if (typeof sender?.tab?.id === 'number' && sender.frameId === 0) executor.onDialogClosed(sender.tab.id);
        sendResponse({ ok: true });
        break;
      case 'bt_get_state':
        sendResponse({ ok: true, data: await getUiSnapshotAsync() });
        break;
      case 'bt_update_settings':
        await saveSettings(msg.patch || {});
        sendResponse({ ok: true, data: await getUiSnapshotAsync() });
        break;
      case 'bt_reconnect':
        bridge.reconnectNow();
        sendResponse({ ok: true, data: await getUiSnapshotAsync() });
        break;
      case 'bt_resolve_approval':
        await resolveApproval(msg.id, msg.decision);
        sendResponse({ ok: true, data: await getUiSnapshotAsync() });
        break;
      case 'bt_clear_timeline':
        recorder.clear();
        broadcastUiState();
        sendResponse({ ok: true, data: await getUiSnapshotAsync() });
        break;
      case 'bt_export_playwright':
        sendResponse({ ok: true, script: recorder.exportPlaywrightScript() });
        break;
      case 'bt_detach_cdp':
        for (const tid of Array.from(cdp.attachedTabs)) {
          await cdp.detach(tid);
        }
        broadcastUiState();
        sendResponse({ ok: true, data: await getUiSnapshotAsync() });
        break;
      case 'bt_reload_extension':
        sendResponse({ ok: true });
        setTimeout(() => chrome.runtime.reload(), 80);
        break;
      case 'bt_focus_tab':
        if (typeof msg.tabId === 'number') {
          const tab = await chrome.tabs.get(msg.tabId).catch(() => null);
          if (tab) {
            await chrome.tabs.update(tab.id, { active: true });
            await chrome.windows.update(tab.windowId, { focused: true });
          }
        }
        sendResponse({ ok: true });
        break;
      default:
        sendResponse({ ok: false, error: 'Unknown UI message' });
    }
  })().catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
  return true;
});

// Initialize immediately on service worker boot
loadSettings().then(() => bridge.start());

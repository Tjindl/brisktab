import { askWorker, showNotResponding } from '../ui/worker.js';
import { describeAction, formatAgo, formatDuration, escapeHtml, hostOf, connectionLabel } from '../ui/describe.js';

const $ = (id) => document.getElementById(id);
let state = null;
const expanded = new Set();
const tabCache = new Map(); // tabId -> { title, url, favIconUrl } | null

function send(msg) {
  return askWorker(msg).then(
    (res) => {
      if (res?.ok && res.data) render(res.data);
      return res;
    },
    (err) => {
      showNotResponding(err?.message || String(err));
      return { ok: false, error: err?.message || String(err) };
    }
  );
}

let toastTimer;
function toast(text) {
  const el = $('toast');
  el.textContent = text;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 2400);
}

function time(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

async function tabInfo(tabId) {
  if (typeof tabId !== 'number') return null;
  if (!tabCache.has(tabId)) {
    const t = await chrome.tabs.get(tabId).catch(() => null);
    tabCache.set(tabId, t ? { title: t.title, url: t.url, favIconUrl: t.favIconUrl } : null);
    setTimeout(() => tabCache.delete(tabId), 5000);
  }
  return tabCache.get(tabId);
}

// ---------------------------------------------------------------- header + now

function renderStatus({ bridge, settings }) {
  const { state: s, text } = connectionLabel({ bridge, settings });
  $('status').dataset.state = s;
  $('statusText').textContent = text;
}

async function renderNow({ bridge, settings, current, recorder, gif }) {
  const now = $('now');
  const last = recorder.entries[0];
  let tabSource = null;

  if (settings.paused) {
    now.dataset.state = 'paused';
    $('nowLine').textContent = 'Paused';
    $('nowWhen').textContent = "The agent can't act in your browser until you resume.";
  } else if (current) {
    now.dataset.state = 'acting';
    $('nowLine').textContent = describeAction(current.tool, current.args).now;
    $('nowWhen').textContent = formatDuration(Date.now() - current.startedAt);
    tabSource = { title: current.tabTitle, url: current.tabUrl, favIconUrl: current.favIconUrl, tabId: current.tabId };
  } else if (last) {
    now.dataset.state = 'done';
    const d = describeAction(last.tool, last.args, last.target);
    $('nowLine').textContent = last.ok ? d.done : d.fail;
    $('nowWhen').textContent = formatAgo(last.ts);
    const info = await tabInfo(last.tabId);
    if (info) tabSource = { ...info, tabId: last.tabId };
  } else if (!bridge.connected) {
    now.dataset.state = 'offline';
    $('nowLine').textContent = 'Not connected to your agent';
    // Without a token the extension waits for native messaging, so Chrome's "host not
    // found" error only means setup hasn't run yet.
    $('nowWhen').textContent = bridge.hostError
      ? bridge.hostError
      : !settings.token
      ? 'Run npx brisktab setup in a terminal. Brisktab connects by itself.'
      : bridge.lastError
        ? `${bridge.lastError}. Check the bridge token in settings.`
        : 'Check the bridge token in settings.';
  } else {
    now.dataset.state = 'idle';
    $('nowLine').textContent = 'Waiting for your agent';
    $('nowWhen').textContent = 'Ask your agent to do something in Chrome and it will show up here.';
  }

  const tabBtn = $('nowTab');
  if (tabSource && (tabSource.title || tabSource.url)) {
    tabBtn.classList.remove('hidden');
    tabBtn.dataset.tabId = tabSource.tabId ?? '';
    $('nowTitle').textContent = tabSource.title || tabSource.url;
    $('nowHost').textContent = hostOf(tabSource.url);
    const fav = $('nowFav');
    if (tabSource.favIconUrl && /^(https?|data):/.test(tabSource.favIconUrl)) fav.src = tabSource.favIconUrl;
    else fav.removeAttribute('src');
  } else {
    tabBtn.classList.add('hidden');
  }

  const paused = !!settings.paused;
  $('pauseLabel').textContent = paused ? 'Resume agent' : 'Stop agent';
  $('pauseGlyph').innerHTML = paused
    ? '<path d="M2 1.2v9.6L11 6z" fill="currentColor"/>'
    : '<rect width="12" height="12" rx="2" fill="currentColor"/>';
  $('btnPause').title = paused ? 'Let the agent act again' : 'Block every agent action until you resume';

  $('recording').classList.toggle('hidden', !gif?.recording);
  if (gif?.recording) {
    $('recordingText').textContent = `Recording a GIF of this tab (${gif.frames} frame${gif.frames === 1 ? '' : 's'})`;
  }
}

// ---------------------------------------------------------------- approvals

// What Chrome's own permission dialog will say, so the user isn't surprised by it.
const GRANT_TEXT = {
  history: 'read your browsing history',
  bookmarks: 'read your bookmarks',
  downloads: 'see and manage your downloads',
};

function renderAsks(list) {
  $('asks').innerHTML = (list || [])
    .map((a) => {
      const d = describeAction(a.tool, a.args || {});
      const why = [];
      if (a.domain) why.push(`On ${escapeHtml(a.domain)}.`);
      const grantText = GRANT_TEXT[a.grant] || a.grant;
      if (a.grant && a.alwaysAsk) {
        why.push(`The first time, Chrome also asks you to let Brisktab ${grantText}. After that you're still asked before every search.`);
      } else if (a.grant) {
        why.push(`Chrome will then ask you to let Brisktab ${grantText}. You only grant that once.`);
      } else if (a.alwaysAsk) {
        why.push('History searches always need your OK.');
      }
      why.push(`It waits up to ${a.grant ? 40 : 25} seconds for you.`);
      return `<div class="ask" data-id="${escapeHtml(a.id)}" ${a.grant ? `data-grant="${escapeHtml(a.grant)}"` : ''} role="alert">
        <div class="ask-what">Allow the agent to ${escapeHtml(d.fail.replace(/^Couldn't /, ''))}?</div>
        <div class="ask-why">${why.join(' ')}</div>
        <div class="ask-actions">
          <button class="btn primary" data-decision="allow">${a.alwaysAsk || !a.grant ? 'Allow once' : 'Allow'}</button>
          ${a.domain && !a.alwaysAsk && !a.grant ? `<button class="btn" data-decision="trust_domain">Always allow on ${escapeHtml(a.domain)}</button>` : ''}
          <button class="btn" data-decision="deny">Deny</button>
        </div>
      </div>`;
    })
    .join('');
}

// ---------------------------------------------------------------- activity log

function entryHtml(e) {
  const d = describeAction(e.tool, e.args, e.target);
  const open = expanded.has(e.id);
  const details = [];
  if (open) {
    if (e.domain) {
      details.push(
        typeof e.tabId === 'number'
          ? `<div>On <button class="link" data-tab-id="${e.tabId}" title="Show this tab">${escapeHtml(e.domain)}</button></div>`
          : `<div>On ${escapeHtml(e.domain)}</div>`
      );
    }
    if (e.error) details.push(`<div class="err">${escapeHtml(e.error)}</div>`);
    if (d.code) details.push(`<pre>${escapeHtml(d.code)}</pre>`);
    if (e.savedPercent > 0) details.push(`<div>Sent only the changes: ${e.savedPercent}% smaller than a full page read.</div>`);
  }
  const steps =
    e.tool === 'batch_actions' && Array.isArray(e.args?.actions)
      ? `<ol class="steps">${e.args.actions
          .slice(0, open ? 25 : 3)
          .map((s) => `<li>${escapeHtml(describeAction(stepTool(s.action), { ...s, hover_only: s.action === 'hover' }).done)}</li>`)
          .join('')}${!open && e.args.actions.length > 3 ? `<li>${e.args.actions.length - 3} more</li>` : ''}</ol>`
      : '';
  return `<li class="entry ${e.ok ? '' : 'fail'}" data-id="${escapeHtml(e.id)}" tabindex="0" aria-expanded="${open}">
    <span class="time num">${time(e.ts)}</span>
    <span class="what">${escapeHtml(e.ok ? d.done : d.fail)}</span>
    <span class="ms num">${formatDuration(e.durationMs)}</span>
    ${steps}
    ${details.length ? `<div class="detail">${details.join('')}</div>` : ''}
  </li>`;
}

function stepTool(action) {
  return (
    { type: 'type_text', select: 'select_option', hover: 'click', wait: 'wait_for' }[action] || action
  );
}

function renderLog(recorder) {
  const entries = recorder.entries || [];
  $('entries').innerHTML = entries.map(entryHtml).join('');
  $('logEmpty').classList.toggle('hidden', entries.length > 0);
  const m = recorder.metrics;
  $('logFoot').textContent =
    m.totalActions > 0
      ? `${m.totalActions} action${m.totalActions === 1 ? '' : 's'}, ${formatDuration(m.avgLatencyMs)} on average${
          m.failedActions ? `, ${m.failedActions} failed` : ''
        }`
      : '';
}

// ---------------------------------------------------------------- settings

function renderSites(id, list, key) {
  $(id).innerHTML = list
    .map(
      (d) => `<li><span>${escapeHtml(d)}</span><button class="btn quiet" data-remove="${escapeHtml(d)}" data-key="${key}" aria-label="Remove ${escapeHtml(d)}">Remove</button></li>`
    )
    .join('');
}

function renderApps({ settings, bridge }) {
  const known = settings.knownApps || [];
  const blocked = new Set(settings.blockedApps || []);
  const live = new Set(bridge.connected ? bridge.apps || [] : []);
  $('appsEmpty').classList.toggle('hidden', known.length > 0);
  $('appsList').innerHTML = known
    .map((name) => {
      const off = blocked.has(name);
      const hint = off ? "Turned off: it can't use Chrome" : live.has(name) ? 'Connected now' : 'Not connected now';
      return `<label class="switch">
        <span>${escapeHtml(name)}<span class="hint">${hint}</span></span>
        <input type="checkbox" data-app="${escapeHtml(name)}" ${off ? '' : 'checked'} />
      </label>`;
    })
    .join('');
}

function renderSettings({ settings, bridge, attachedCdpTabs }) {
  renderApps({ settings, bridge });
  for (const r of document.querySelectorAll('input[name="mode"]')) {
    r.checked = r.value === (settings.permissionMode || 'autopilot');
  }
  $('chkHighlights').checked = settings.showActionHighlights !== false;
  $('chkBanner').checked = settings.showActiveBanner !== false;
  $('chkAutoGroup').checked = settings.autoGroupTabs !== false;
  $('chkNative').checked = settings.preferNative !== false;
  renderSites('trustedList', settings.trustedDomains || [], 'trustedDomains');
  renderSites('blockedList', settings.blockedDomains || [], 'blockedDomains');
  if (document.activeElement !== $('wsPort')) $('wsPort').value = settings.wsPort || 19229;
  if (document.activeElement !== $('bridgeToken')) $('bridgeToken').value = settings.token || '';

  const err = $('bridgeErr');
  const problem = bridge.hostError || bridge.lastError || '';
  err.classList.toggle('hidden', bridge.connected || !problem);
  err.textContent = problem;

  const n = attachedCdpTabs?.length || 0;
  $('cdpStatus').textContent =
    n > 0 ? `Debugger attached to ${n} tab${n === 1 ? '' : 's'} (shows Chrome's banner).` : 'Debugger not attached.';
  $('btnDetachCdp').disabled = n === 0;
  renderGrants();
}

async function renderGrants() {
  for (const box of document.querySelectorAll('input.grant')) {
    box.checked = await chrome.permissions.contains({ permissions: [box.dataset.permission] }).catch(() => false);
  }
}

for (const box of document.querySelectorAll('input.grant')) {
  box.addEventListener('change', () => {
    const permissions = [box.dataset.permission];
    // request() has to run inside the click, and Chrome then shows its own confirmation.
    (box.checked ? chrome.permissions.request({ permissions }) : chrome.permissions.remove({ permissions }))
      .catch(() => false)
      .finally(renderGrants);
  });
}

async function render(next) {
  state = next;
  renderStatus(state);
  renderAsks(state.pendingApprovals);
  renderLog(state.recorder);
  renderSettings(state);
  await renderNow(state);
}

// Elapsed time on the running action.
setInterval(() => {
  if (state?.current && !state.settings.paused) {
    $('nowWhen').textContent = formatDuration(Date.now() - state.current.startedAt);
  } else if (state?.recorder.entries[0] && $('now').dataset.state === 'done') {
    $('nowWhen').textContent = formatAgo(state.recorder.entries[0].ts);
  }
}, 500);

// ---------------------------------------------------------------- events

const update = (patch) => send({ type: 'bt_update_settings', patch });
const focusTab = (tabId) => chrome.runtime.sendMessage({ type: 'bt_focus_tab', tabId: Number(tabId) });

$('btnPause').addEventListener('click', () => state && update({ paused: !state.settings.paused }));
$('nowTab').addEventListener('click', (e) => e.currentTarget.dataset.tabId && focusTab(e.currentTarget.dataset.tabId));

$('asks').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-decision]');
  const card = e.target.closest('.ask');
  if (!btn || !card) return;
  const { id, grant } = card.dataset;
  if (grant && btn.dataset.decision === 'allow') {
    // Must run inside the click: Chrome shows permission dialogs only for a user gesture.
    chrome.permissions
      .request({ permissions: [grant] })
      .catch(() => false)
      .then((ok) => send({ type: 'bt_resolve_approval', id, decision: ok ? 'allow' : 'deny' }));
    return;
  }
  send({ type: 'bt_resolve_approval', id, decision: btn.dataset.decision });
});

function toggleEntry(li) {
  const id = li.dataset.id;
  expanded.has(id) ? expanded.delete(id) : expanded.add(id);
  if (state) renderLog(state.recorder);
}
$('entries').addEventListener('click', (e) => {
  const tabBtn = e.target.closest('button[data-tab-id]');
  if (tabBtn) return focusTab(tabBtn.dataset.tabId);
  const li = e.target.closest('.entry');
  if (li) toggleEntry(li);
});
$('entries').addEventListener('keydown', (e) => {
  const li = e.target.closest('.entry');
  if (li && (e.key === 'Enter' || e.key === ' ')) {
    e.preventDefault();
    toggleEntry(li);
  }
});

$('btnClear').addEventListener('click', () => {
  expanded.clear();
  send({ type: 'bt_clear_timeline' });
});
$('btnExportPw').addEventListener('click', async () => {
  const res = await chrome.runtime.sendMessage({ type: 'bt_export_playwright' });
  if (res?.script) {
    await navigator.clipboard.writeText(res.script);
    toast('Copied a Playwright test of these actions');
  }
});

// Move focus between views for keyboard users only (e.detail === 0 means keyboard activation).
$('btnOpenSettings').addEventListener('click', (e) => {
  $('viewMain').classList.add('hidden');
  $('viewSettings').classList.remove('hidden');
  if (e.detail === 0) $('btnCloseSettings').focus();
});
$('btnCloseSettings').addEventListener('click', (e) => {
  $('viewSettings').classList.add('hidden');
  $('viewMain').classList.remove('hidden');
  if (e.detail === 0) $('btnOpenSettings').focus();
});

$('modes').addEventListener('change', (e) => e.target.name === 'mode' && update({ permissionMode: e.target.value }));
$('chkHighlights').addEventListener('change', (e) => update({ showActionHighlights: e.target.checked }));
$('chkBanner').addEventListener('change', (e) => update({ showActiveBanner: e.target.checked }));
$('chkAutoGroup').addEventListener('change', (e) => update({ autoGroupTabs: e.target.checked }));
$('chkNative').addEventListener('change', (e) => update({ preferNative: e.target.checked }));
$('appsList').addEventListener('change', (e) => {
  const name = e.target.dataset.app;
  if (!name || !state) return;
  const blocked = new Set(state.settings.blockedApps || []);
  e.target.checked ? blocked.delete(name) : blocked.add(name);
  update({ blockedApps: [...blocked] });
  toast(e.target.checked ? `${name} can use Chrome again` : `${name} can't use Chrome now`);
});

for (const form of document.querySelectorAll('form.add')) {
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const input = form.querySelector('input');
    const val = input.value.trim().toLowerCase();
    if (!val || !state) return;
    const key = form.dataset.key;
    input.value = '';
    update({ [key]: [...new Set([...(state.settings[key] || []), val])] });
  });
}
document.body.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-remove]');
  if (!btn || !state) return;
  const key = btn.dataset.key;
  update({ [key]: (state.settings[key] || []).filter((x) => x !== btn.dataset.remove) });
});

$('btnToggleToken').addEventListener('click', () => {
  const input = $('bridgeToken');
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  $('btnToggleToken').textContent = show ? 'Hide' : 'Show';
});
$('btnSaveBridge').addEventListener('click', () => {
  update({ wsPort: Number($('wsPort').value) || 19229, token: $('bridgeToken').value.trim() });
  toast('Saved. Reconnecting…');
});
$('btnReconnect').addEventListener('click', () => {
  send({ type: 'bt_reconnect' });
  toast('Reconnecting…');
});
$('btnDetachCdp').addEventListener('click', () => {
  send({ type: 'bt_detach_cdp' });
  toast('Debugger detached');
});
$('btnReloadExt').addEventListener('click', () => {
  toast('Reloading…');
  chrome.runtime.sendMessage({ type: 'bt_reload_extension' });
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'bt_state_update' && msg.payload) render(msg.payload);
});

send({ type: 'bt_get_state' }).then((res) => {
  if (!res?.ok) showNotResponding(res?.error);
});

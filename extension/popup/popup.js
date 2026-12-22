import { describeAction, formatAgo, formatDuration } from '../ui/describe.js';

const $ = (id) => document.getElementById(id);
let state = null;

function send(msg) {
  return chrome.runtime.sendMessage(msg).then((res) => {
    if (res?.ok && res.data) render(res.data);
    return res;
  });
}

function render(next) {
  state = next;
  const { bridge, settings, recorder, current } = state;
  const connected = bridge.connected;

  const status = $('status');
  if (settings.paused) {
    status.dataset.state = 'paused';
    $('statusText').textContent = 'Paused';
  } else if (connected && bridge.sessions > 0) {
    status.dataset.state = 'live';
    $('statusText').textContent = 'Connected to your agent';
  } else if (connected) {
    status.dataset.state = 'waiting';
    $('statusText').textContent = 'Bridge running, no agent session open';
  } else {
    status.dataset.state = 'offline';
    $('statusText').textContent = 'Not connected';
  }

  // Setup takes over the popup until there is a connection: that's the only thing to do.
  $('setup').classList.toggle('hidden', connected);
  $('now').classList.toggle('hidden', !connected);
  $('modesSection').classList.toggle('hidden', !connected);
  const err = $('err');
  err.classList.toggle('hidden', connected || !bridge.lastError || !settings.token);
  err.textContent = bridge.lastError ? `${bridge.lastError}.` : '';
  if (document.activeElement !== $('bridgeToken')) $('bridgeToken').value = settings.token || '';
  if (document.activeElement !== $('wsPort')) $('wsPort').value = settings.wsPort || 19229;

  const now = $('now');
  const last = recorder.entries[0];
  if (settings.paused) {
    now.dataset.state = 'paused';
    $('nowLine').textContent = 'Paused';
    $('nowWhen').textContent = "The agent can't act until you resume.";
  } else if (current) {
    now.dataset.state = 'acting';
    $('nowLine').textContent = describeAction(current.tool, current.args).now;
    $('nowWhen').textContent = formatDuration(Date.now() - current.startedAt);
  } else if (last) {
    now.dataset.state = 'done';
    const d = describeAction(last.tool, last.args, last.target);
    $('nowLine').textContent = last.ok ? d.done : d.fail;
    $('nowWhen').textContent = formatAgo(last.ts);
  } else {
    now.dataset.state = 'idle';
    $('nowLine').textContent = 'Waiting for your agent';
    $('nowWhen').textContent = 'Actions appear here as the agent works.';
  }
  $('pauseLabel').textContent = settings.paused ? 'Resume agent' : 'Stop agent';
  $('pauseGlyph').innerHTML = settings.paused
    ? '<path d="M2 1.2v9.6L11 6z" fill="currentColor"/>'
    : '<rect width="12" height="12" rx="2" fill="currentColor"/>';

  for (const r of document.querySelectorAll('input[name="mode"]')) {
    r.checked = r.value === (settings.permissionMode || 'autopilot');
  }
}

$('btnPause').addEventListener('click', () => state && send({ type: 'bt_update_settings', patch: { paused: !state.settings.paused } }));

$('modes').addEventListener('change', (e) => {
  if (e.target.name === 'mode') send({ type: 'bt_update_settings', patch: { permissionMode: e.target.value } });
});

$('tokenForm').addEventListener('submit', (e) => {
  e.preventDefault();
  send({
    type: 'bt_update_settings',
    patch: { token: $('bridgeToken').value.trim(), wsPort: Number($('wsPort').value) || 19229 },
  });
});

$('btnSidePanel').addEventListener('click', async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.windowId && chrome.sidePanel?.open) {
    await chrome.sidePanel.open({ windowId: tab.windowId });
    window.close();
  }
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'bt_state_update' && msg.payload) render(msg.payload);
});

send({ type: 'bt_get_state' });

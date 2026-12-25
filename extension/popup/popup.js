import { askWorker, showNotResponding } from '../ui/worker.js';
import { describeAction, formatAgo, formatDuration, connectionLabel } from '../ui/describe.js';

const $ = (id) => document.getElementById(id);
let state = null;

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

function render(next) {
  state = next;
  const { bridge, settings, recorder, current } = state;
  const connected = bridge.connected;

  const label = connectionLabel({ bridge, settings });
  $('status').dataset.state = label.state;
  $('statusText').textContent = label.text;

  // Setup takes over the popup until there is a connection: that's the only thing to do.
  $('setup').classList.toggle('hidden', connected);
  $('now').classList.toggle('hidden', !connected);
  $('modesSection').classList.toggle('hidden', !connected);
  // Without a token, Chrome's own "host not found" only means setup hasn't run, which the steps
  // already say; a message from the host (bridge removed, won't start) is always worth showing.
  const err = $('err');
  const problem = bridge.hostError || (settings.token ? bridge.lastError : '');
  err.classList.toggle('hidden', connected || !problem);
  err.textContent = problem ? `${problem.replace(/\.$/, '')}.` : '';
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

send({ type: 'bt_get_state' }).then((res) => {
  if (!res?.ok) showNotResponding(res?.error);
});

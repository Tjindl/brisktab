import test from 'node:test';
import assert from 'node:assert/strict';
import { describeAction, formatDuration } from '../extension/ui/describe.js';

test('describeAction phrases actions in plain language for the side panel', () => {
  assert.deepEqual(describeAction('click', { ref: 'e4' }, 'Submit'), {
    now: 'Clicking “Submit”',
    done: 'Clicked “Submit”',
    fail: "Couldn't click “Submit”",
  });
  assert.equal(describeAction('type_text', { text: 'Ada', selector: '#name' }).done, 'Typed “Ada” into #name');
  assert.equal(describeAction('navigate', { url: 'https://example.com/docs' }).now, 'Opening example.com/docs');
  assert.equal(describeAction('navigate', { url: 'back' }).done, 'Went back');
  assert.equal(describeAction('press_key', { key: 'Tab', repeat: 3 }).done, 'Pressed Tab 3 times');
  assert.equal(describeAction('upload_file', { files: [{ name: 'a.pdf' }] }).done, 'Uploaded a.pdf');
  assert.equal(describeAction('batch_actions', { actions: [{}, {}] }).now, 'Running 2 steps');
  assert.equal(formatDuration(56), '56 ms');
  assert.equal(formatDuration(1520), '1.5 s');
});

test('the status line names the connected apps, and says when they are turned off', async () => {
  const { connectionLabel } = await import('../extension/ui/describe.js');
  const bridge = (patch) => ({ connected: true, sessions: 0, apps: [], ...patch });
  assert.deepEqual(connectionLabel({ bridge: bridge({ connected: false }), settings: {} }), { state: 'offline', text: 'Not connected' });
  assert.equal(connectionLabel({ bridge: bridge(), settings: {} }).text, 'Ready, no AI app connected');
  assert.equal(connectionLabel({ bridge: bridge({ sessions: 2, apps: ['Claude Code', 'Cursor'] }), settings: {} }).text, 'Connected to Claude Code and Cursor');
  assert.equal(connectionLabel({ bridge: bridge({ sessions: 1 }), settings: {} }).text, 'Connected to your AI app', 'an older server sends no name');
  const off = connectionLabel({ bridge: bridge({ sessions: 1, apps: ['Cursor'] }), settings: { blockedApps: ['Cursor'] } });
  assert.deepEqual(off, { state: 'waiting', text: 'Cursor connected, turned off' });
  assert.equal(connectionLabel({ bridge: bridge({ sessions: 1 }), settings: { paused: true } }).text, 'Paused');
});

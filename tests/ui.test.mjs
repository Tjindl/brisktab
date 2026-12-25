import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { checklist, checklistStep, waitFor, listNames } from '../bin/lib/ui.mjs';

/** A stand-in for an interactive terminal: raw-mode input and a captured output. */
function fakeTerminal() {
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = (on) => {
    input.isRaw = on;
  };
  const output = new PassThrough();
  output.isTTY = false; // keeps the captured text free of colour codes
  let text = '';
  output.on('data', (d) => (text += d));
  return { input, output, text: () => text };
}

const DOWN = '\x1b[B';
const UP = '\x1b[A';

test('checklistStep moves, wraps, toggles and confirms', () => {
  let s = { cursor: 0, checked: [false, false, true] };
  s = checklistStep(s, { name: 'up' });
  assert.equal(s.cursor, 2, 'up from the top wraps to the bottom');
  s = checklistStep(s, { name: 'space' });
  assert.deepEqual(s.checked, [false, false, false]);
  s = checklistStep(s, { name: 'a' });
  assert.deepEqual(s.checked, [true, true, true], 'a selects all');
  s = checklistStep(s, { name: 'a' });
  assert.deepEqual(s.checked, [false, false, false], 'a again clears all');
  assert.equal(checklistStep(s, { name: 'return' }).done, 'confirm');
  assert.equal(checklistStep(s, { name: 'escape' }).done, 'cancel');
  assert.equal(checklistStep(s, { name: 'c', ctrl: true }).done, 'abort');
  assert.equal(checklistStep(s, { name: 'x' }), s, 'other keys change nothing');
});

test('checklist returns what the user picked with the keyboard', async () => {
  const t = fakeTerminal();
  const picked = checklist({
    question: 'Which AI apps can use Chrome?',
    items: [{ label: 'Antigravity' }, { label: 'Claude Code', checked: true, note: 'has access' }, { label: 'Cursor' }],
    input: t.input,
    output: t.output,
  });
  // Select Antigravity, move down twice, select Cursor, back up once, unselect Claude Code.
  for (const k of [' ', DOWN, DOWN, ' ', UP, ' ', '\r']) t.input.write(k);
  assert.deepEqual(await picked, [true, false, true]);
  assert.match(t.text(), /Which AI apps can use Chrome\?/);
  assert.match(t.text(), /Claude Code {2}has access/);
  assert.equal(t.input.isRaw, false, 'raw mode is restored');
});

test('checklist resolves to null on Escape', async () => {
  const t = fakeTerminal();
  const picked = checklist({ question: 'Q', items: [{ label: 'A' }], input: t.input, output: t.output });
  t.input.write('\x1b');
  // A lone Escape is only reported once readline knows no sequence follows it.
  assert.equal(await picked, null);
});

test('waitFor stops when the check passes, and when the user presses Enter', async () => {
  let calls = 0;
  const t = fakeTerminal();
  const done = await waitFor({ label: 'Waiting', check: async () => ++calls >= 2, intervalMs: 10, input: t.input, output: t.output });
  assert.equal(done, 'done');
  assert.match(t.text(), /Waiting/);

  const t2 = fakeTerminal();
  const skipped = waitFor({ label: 'Waiting', check: async () => false, intervalMs: 10, input: t2.input, output: t2.output });
  t2.input.write('\r');
  assert.equal(await skipped, 'skipped');

  const t3 = fakeTerminal();
  assert.equal(await waitFor({ label: 'W', check: async () => false, intervalMs: 5, timeoutMs: 30, input: t3.input, output: t3.output }), 'timeout');
});

test('listNames joins names the way a sentence does', () => {
  assert.equal(listNames([]), '');
  assert.equal(listNames(['Cursor']), 'Cursor');
  assert.equal(listNames(['Antigravity', 'Cursor']), 'Antigravity and Cursor');
  assert.equal(listNames(['A', 'B', 'C']), 'A, B and C');
});

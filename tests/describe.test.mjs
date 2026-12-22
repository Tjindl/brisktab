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

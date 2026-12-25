import test from 'node:test';
import assert from 'node:assert/strict';
import { TOOL_SCHEMAS } from '../server/tool-schemas.mjs';
import { checkToolArgs } from '../server/tool-args.mjs';

const tool = (name) => TOOL_SCHEMAS.find((t) => t.name === name);

test('a missing required argument is named, with what it is for', () => {
  const r = checkToolArgs(tool('navigate'), { tab_id: 3 });
  assert.match(r.error, /^navigate wasn't run: url is required: Destination URL/);
});

test('a misspelled argument is reported instead of silently ignored', () => {
  const r = checkToolArgs(tool('navigate'), { url: 'example.com', waitUntil: 'load' });
  assert.match(r.error, /waitUntil isn't an argument here \(use tab_id, url, wait_until, timeout_ms\)/);
});

test('values whose meaning is clear are converted, not rejected', () => {
  const r = checkToolArgs(tool('navigate'), { url: 'example.com', tab_id: '12', wait_until: 'LOAD', timeout_ms: null });
  assert.equal(r.error, '');
  assert.deepEqual(r.args, { url: 'example.com', tab_id: 12, wait_until: 'load' });

  const close = checkToolArgs(tool('tab_close'), { tab_ids: '[4, "5"]' });
  assert.deepEqual(close.args.tab_ids, [4, 5]);
  assert.deepEqual(checkToolArgs(tool('tab_close'), { tab_ids: 7 }).args.tab_ids, [7], 'a single id becomes a list');
});

test('values that do not fit say what was expected and what came', () => {
  assert.match(checkToolArgs(tool('navigate'), { url: 'x', tab_id: 'first' }).error, /tab_id must be an integer \(got "first"\)/);
  assert.match(checkToolArgs(tool('navigate'), { url: 'x', wait_until: 'networkidle' }).error, /wait_until must be one of domcontentloaded, load, settle, none \(got "networkidle"\)/);
  assert.match(checkToolArgs(tool('navigate'), 'go to example.com').error, /arguments must be an object/);
});

test('batch steps are checked too, with their position', () => {
  const r = checkToolArgs(tool('batch_actions'), { actions: [{ action: 'click', ref: 'e1' }, { action: 'tap', ref: 'e2' }] });
  assert.match(r.error, /actions\[1\]\.action must be one of click, hover/);
});

test('an empty string is a value, not a missing argument', () => {
  assert.equal(checkToolArgs(tool('type_text'), { text: '', clear: true }).error, '');
});

test('every tool schema accepts a call built from its own required arguments', () => {
  const sample = { string: 'x', integer: 1, number: 1, boolean: true, array: [], object: {} };
  for (const t of TOOL_SCHEMAS) {
    const props = t.inputSchema.properties || {};
    const args = Object.fromEntries((t.inputSchema.required || []).map((k) => [k, props[k].enum ? props[k].enum[0] : sample[props[k].type]]));
    assert.equal(checkToolArgs(t, args).error, '', t.name);
  }
});

test("a list with the wrong number of items says how many it needs, before Chrome sees it", () => {
  for (const region of [-1, [1, 2], [0, 0, 100, 100, 5]]) {
    const r = checkToolArgs(tool('screenshot'), { region });
    assert.match(r.error, /^screenshot wasn't run: region must have 4 items \(got \d\)/, JSON.stringify(region));
  }
  assert.equal(checkToolArgs(tool('screenshot'), { region: [0, 0, 100, 100] }).error, '');
  const steps = Array.from({ length: 26 }, () => ({ action: 'wait', ms: 1 }));
  assert.match(checkToolArgs(tool('batch_actions'), { actions: steps }).error, /actions can have at most 25 items \(got 26\)/);
  assert.equal(checkToolArgs(tool('batch_actions'), { actions: steps.slice(0, 25) }).error, '');
});

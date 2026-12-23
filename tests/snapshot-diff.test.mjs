import test from 'node:test';
import assert from 'node:assert/strict';
import { formatFullSnapshot, diffSnapshots } from '../extension/shared/snapshot-diff.js';

function makeSnapshot(overrides = {}) {
  const baseElements = [];
  for (let i = 1; i <= 30; i++) {
    baseElements.push({
      ref: `e${i}`,
      role: i % 2 === 0 ? 'button' : 'link',
      tag: i % 2 === 0 ? 'button' : 'a',
      name: `Action Item ${i}`,
      stableKey: `0|btn|id_${i}|Action Item ${i}`,
    });
  }
  return {
    title: 'Dashboard',
    url: 'https://app.example.com/dashboard',
    mode: 'interactive',
    viewport: { width: 1280, height: 800 },
    scroll: { x: 0, y: 0, maxY: 1200 },
    elements: baseElements,
    ...overrides,
  };
}

test('diffSnapshots returns compact delta and reports significant token savings', () => {
  const prev = makeSnapshot();
  const next = makeSnapshot();
  // Modify 1 element, add 1 element, remove 1 element
  next.elements[0] = { ...next.elements[0], disabled: true };
  next.elements.pop();
  next.elements.push({
    ref: 'e31',
    role: 'button',
    tag: 'button',
    name: 'Confirm Save',
    stableKey: '0|btn|confirm|Confirm Save',
  });

  const res = diffSnapshots(prev, next);
  assert.equal(res.isDiff, true);
  assert.equal(res.added, 1);
  assert.equal(res.changed, 1);
  assert.equal(res.removed, 1);
  assert.match(res.text, /\+ \[e31\] button "Confirm Save"/);
  assert.match(res.text, /~ \[e1\] link "Action Item 1" \(disabled\)/);
  assert.match(res.text, /- \[e30\] button "Action Item 30"/);
  assert.ok(res.savedPercent >= 60, `Expected >=60% token savings, got ${res.savedPercent}%`);
});

test('diffSnapshots falls back to full snapshot when URL changes', () => {
  const prev = makeSnapshot();
  const next = makeSnapshot({ url: 'https://app.example.com/settings', title: 'Settings' });
  const res = diffSnapshots(prev, next);
  assert.equal(res.isDiff, false);
  assert.equal(res.reason, 'url_changed');
  assert.match(res.text, /PAGE: Settings/);
});

test('formatFullSnapshot respects token budget and reports omitted count', () => {
  const big = makeSnapshot();
  const res = formatFullSnapshot(big, { maxTokens: 90 });
  assert.ok(res.omitted > 0);
  assert.match(res.text, /more elements omitted by token budget/);
});

test('formatFullSnapshot reports when the page hit the element limit', () => {
  const res = formatFullSnapshot({ ...makeSnapshot(), capped: 1600 }, { maxTokens: 100000 });
  assert.match(res.text, /stopped at the 1600-element limit; the page has more/);
  assert.doesNotMatch(formatFullSnapshot(makeSnapshot()).text, /element limit/);
});

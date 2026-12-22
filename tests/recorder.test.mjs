import test from 'node:test';
import assert from 'node:assert/strict';
import { ActionRecorder } from '../extension/background/recorder.js';

test('ActionRecorder tracks telemetry metrics and exports runnable Playwright script', () => {
  const rec = new ActionRecorder();
  rec.record({
    tool: 'navigate',
    domain: 'localhost',
    args: { url: 'http://localhost:3000/login' },
    durationMs: 120,
  });
  rec.record({
    tool: 'batch_actions',
    domain: 'localhost',
    batchSteps: 3,
    savedTokens: 1450,
    savedPercent: 82,
    args: {
      actions: [
        { action: 'type', selector: '#email', text: 'dev@example.com' },
        { action: 'click', selector: 'button[type="submit"]' },
        { action: 'wait_for', text: 'Welcome back' },
      ],
    },
    durationMs: 280,
  });

  const summary = rec.getSummary();
  assert.equal(summary.metrics.totalActions, 2);
  assert.equal(summary.metrics.avgLatencyMs, 200);
  assert.equal(summary.metrics.tokensSaved, 1450);
  assert.equal(summary.metrics.batchStepsCollapsed, 2);

  const script = rec.exportPlaywrightScript();
  assert.match(script, /page\.goto\("http:\/\/localhost:3000\/login"\)/);
  assert.match(script, /locator\("#email"\)\.fill\("dev@example\.com"\)/);
  assert.match(script, /locator\("button\[type=\\"submit\\"\]"\)\.click\(\)/);
  assert.match(script, /getByText\("Welcome back"\)/);
});

test('ActionRecorder strips uploaded file bytes and caps long strings', () => {
  const rec = new ActionRecorder();
  const item = rec.record({
    tool: 'upload_file',
    args: { selector: '#f', paths: ['/tmp/a.png'], files: [{ name: 'a.png', type: 'image/png', base64: 'A'.repeat(4000) }] },
  });
  assert.deepEqual(item.args.files, [{ name: 'a.png', type: 'image/png', size: 3000 }]);
  assert.ok(!JSON.stringify(item.args).includes('AAAA'));
  const js = rec.record({ tool: 'execute_js', args: { code: 'x'.repeat(5000) } });
  assert.equal(js.args.code.length, 2001);
  assert.match(rec.exportPlaywrightScript(), /setInputFiles\(\["\/tmp\/a.png"\]\)/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeUrl } from '../extension/background/tool-executor.js';

test('normalizeUrl adds the right scheme and leaves real URLs alone', () => {
  assert.equal(normalizeUrl('example.com/path'), 'https://example.com/path');
  assert.equal(normalizeUrl('localhost:3000'), 'http://localhost:3000');
  assert.equal(normalizeUrl('localhost:5173/app?x=1'), 'http://localhost:5173/app?x=1');
  assert.equal(normalizeUrl('127.0.0.1:8080'), 'http://127.0.0.1:8080');
  assert.equal(normalizeUrl('http://site.test'), 'http://site.test');
  assert.equal(normalizeUrl('file:///tmp/a.html'), 'file:///tmp/a.html');
  assert.equal(normalizeUrl('about:blank'), 'about:blank');
  assert.equal(normalizeUrl('  https://a.b  '), 'https://a.b');
});

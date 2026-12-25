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

test('a page that failed to load is an error that says why; a stopped or slow load is a note', async () => {
  const { navigationProblem } = await import('../extension/background/tool-executor.js');
  assert.deepEqual(navigationProblem({ outcome: 'complete' }, 'example.com', 15000), {});
  const dns = navigationProblem({ outcome: 'error', error: 'net::ERR_NAME_NOT_RESOLVED' }, 'exmaple.com', 15000);
  assert.match(dns.error, /Couldn't load exmaple\.com: net::ERR_NAME_NOT_RESOLVED \(the address doesn't exist/);
  assert.match(navigationProblem({ outcome: 'error', error: 'net::ERR_CONNECTION_REFUSED' }, 'localhost:3000', 15000).error, /is it running\?/);
  assert.match(navigationProblem({ outcome: 'error', error: 'net::ERR_SOMETHING_NEW' }, 'x', 15000).error, /net::ERR_SOMETHING_NEW\. The tab/);
  assert.match(navigationProblem({ outcome: 'error', error: 'net::ERR_ABORTED' }, 'x', 15000).note, /download/);
  assert.match(navigationProblem({ outcome: 'timeout' }, 'x', 15000).note, /still loading after 15 s/);
  assert.match(navigationProblem({ outcome: 'closed' }, 'x', 15000).error, /tab was closed/);
});

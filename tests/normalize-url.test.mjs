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

test('raw Chrome errors become what happened and what to do; other messages pass through', async () => {
  const { explainChromeError } = await import('../extension/background/tool-executor.js');
  const cases = [
    ['No tab with id: 42.', /Tab 42 isn't open anymore .*tabs_list/],
    ['No window with id: 7.', /Window 7 isn't open anymore/],
    ['Tabs cannot be edited right now (user may be dragging a tab).', /dragging a tab\. Wait a second/],
    ['Frame with ID 0 is showing error page', /Chrome's error page .*navigate/],
    ['No frame with id 9 in tab with id 3', /Frame 9 isn't in this tab anymore/],
    ['Frame with ID 0 was removed.', /navigated or reloaded while click was running.*check whether the action happened/],
    ['Could not establish connection. Receiving end does not exist.', /navigated or reloaded/],
    ['Cannot access contents of url "file:///tmp/a.html". Extension manifest must request access to this URL.', /Allow access to file URLs/],
    ['Cannot navigate to a file URL without local file access.', /Allow access to file URLs/],
    ['Cannot access a chrome:// URL', /Chrome doesn't let extensions read or act on this page.*click can't run here/],
    ['The extensions gallery cannot be scripted.', /Chrome Web Store are off-limits/],
    ['This page cannot be scripted due to an ExtensionsSettings policy.', /organization blocks extensions/],
    ['Another debugger is already attached to the tab with id: 5.', /DevTools.*close DevTools.*trusted: true/],
    ['Debugger is not attached to the tab with id: 5.', /stopped Brisktab's debugger.*Cancel/],
  ];
  for (const [raw, want] of cases) assert.match(explainChromeError(raw, 'click'), want, raw);

  // A blank tab: told by the tab's address when Chrome's message doesn't say.
  assert.match(explainChromeError('Cannot access contents of url "about:blank". Extension manifest must request permission to access this host.', 'read_page'), /tab is blank .*navigate first/);
  // Chrome's other wording, while a new blank tab's first document is still committing.
  const opaque = 'Cannot access "about:blank" at origin "null". Extension must have permission to access the frame\'s origin, and matchAboutBlank must be true.';
  assert.match(explainChromeError(opaque, 'read_page'), /tab is blank .*navigate first/);
  assert.match(explainChromeError('Cannot access contents of the page. Extension manifest must request permission to access the respective host.', 'screenshot', {}, 'about:blank'), /tab is blank/);
  assert.match(explainChromeError('Cannot access contents of the page. Extension manifest must request permission to access the respective host.', 'screenshot', {}, 'https://chromewebstore.google.com/'), /off-limits/);

  assert.equal(
    explainChromeError(`{"code":-32602,"data":"Failed to deserialize params.url","message":"Invalid parameters"}`, 'cdp_command', { method: 'Page.navigate' }),
    "Chrome's debugger rejected Page.navigate: Invalid parameters (Failed to deserialize params.url)."
  );
  // Brisktab's own messages, and anything unknown, are left alone, so translating twice changes nothing.
  for (const own of ['Element ref "e9" is stale or detached. Call read_page to refresh refs.', 'something new']) {
    assert.equal(explainChromeError(own, 'click'), own);
  }
  const once = explainChromeError('No tab with id: 42.', 'click');
  assert.equal(explainChromeError(once, 'click'), once);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SETTINGS, PERMISSION_MODES } from '../extension/shared/constants.js';
import { evaluatePermission, matchesDomainPattern } from '../extension/shared/permissions.js';

test('matchesDomainPattern supports exact hosts, wildcard subdomains, and scheme globs', () => {
  assert.equal(matchesDomainPattern('http://localhost:3000/app', 'localhost'), true);
  assert.equal(matchesDomainPattern('https://api.staging.example.com', '*.example.com'), true);
  assert.equal(matchesDomainPattern('https://example.com', '*.example.com'), true);
  assert.equal(matchesDomainPattern('https://evil-example.com', '*.example.com'), false);
  assert.equal(matchesDomainPattern('chrome://settings', 'chrome://*'), true);
});

test('DEFAULT_SETTINGS enables autonomous Autopilot out of the box', () => {
  assert.equal(DEFAULT_SETTINGS.permissionMode, PERMISSION_MODES.AUTOPILOT);
  const res = evaluatePermission({
    tool: 'click',
    url: 'https://github.com/Tjindl/brisktab',
    settings: DEFAULT_SETTINGS,
  });
  assert.equal(res.allow, true);
  assert.equal(res.needsApproval, false);

  // Navigating away from chrome://extensions is allowed cleanly
  const navAway = evaluatePermission({
    tool: 'navigate',
    url: 'chrome://extensions/',
    settings: DEFAULT_SETTINGS,
  });
  assert.equal(navAway.allow, true);
});

test('evaluatePermission enforces Kill Switch, blocklist, and Balanced/Strict/Autopilot modes', () => {
  const paused = evaluatePermission({
    tool: 'read_page',
    url: 'http://localhost:3000',
    settings: { ...DEFAULT_SETTINGS, paused: true },
  });
  assert.equal(paused.allow, false);
  assert.equal(paused.needsApproval, false);

  const blocked = evaluatePermission({
    tool: 'click',
    url: 'https://portal.bank.com/transfer',
    settings: {
      ...DEFAULT_SETTINGS,
      permissionMode: PERMISSION_MODES.AUTOPILOT,
      blockedDomains: ['*.bank.com'],
    },
  });
  assert.equal(blocked.allow, false);
  assert.equal(blocked.needsApproval, false);

  const localClick = evaluatePermission({
    tool: 'click',
    url: 'http://localhost:5173',
    settings: { ...DEFAULT_SETTINGS, permissionMode: PERMISSION_MODES.BALANCED },
  });
  assert.equal(localClick.allow, true);

  const untrustedClick = evaluatePermission({
    tool: 'click',
    url: 'https://shop.example.org/cart',
    settings: { ...DEFAULT_SETTINGS, permissionMode: PERMISSION_MODES.BALANCED },
  });
  assert.equal(untrustedClick.allow, false);
  assert.equal(untrustedClick.needsApproval, true);

  const untrustedRead = evaluatePermission({
    tool: 'read_page',
    url: 'https://shop.example.org/cart',
    settings: { ...DEFAULT_SETTINGS, permissionMode: PERMISSION_MODES.BALANCED },
  });
  assert.equal(untrustedRead.allow, true);

  const strictLocal = evaluatePermission({
    tool: 'type_text',
    url: 'http://localhost:5173',
    settings: { ...DEFAULT_SETTINGS, permissionMode: PERMISSION_MODES.STRICT },
  });
  assert.equal(strictLocal.allow, false);
  assert.equal(strictLocal.needsApproval, true);
});

test('history_search asks in every mode and ignores trusted sites; paused still blocks it', () => {
  for (const permissionMode of Object.values(PERMISSION_MODES)) {
    const v = evaluatePermission({ tool: 'history_search', settings: { permissionMode, trustedDomains: ['*'] } });
    assert.equal(v.allow, false, permissionMode);
    assert.equal(v.needsApproval, true, permissionMode);
    assert.equal(v.alwaysAsk, true, permissionMode);
  }
  const paused = evaluatePermission({ tool: 'history_search', settings: { paused: true } });
  assert.equal(paused.needsApproval, false);
});

test('opening a tab at an address asks in "Ask every time" mode, as navigate does', async () => {
  const { destinationUrls } = await import('../extension/background/tool-executor.js');
  const verdict = (args, permissionMode, extra = {}) =>
    evaluatePermission({
      tool: 'tab_create',
      url: args.url,
      settings: { permissionMode, ...extra },
      destinations: destinationUrls('tab_create', args),
    });

  // No scheme: the ask still names the site the tab would open.
  for (const url of ['https://other.example/?q=private', 'other.example/?q=private']) {
    const v = verdict({ url }, PERMISSION_MODES.STRICT);
    assert.equal(v.allow, false, url);
    assert.equal(v.needsApproval, true, url);
    assert.equal(v.domain, 'other.example', url);
  }
  // Trusted sites ask too, as they do for navigate in this mode.
  assert.equal(verdict({ url: 'https://other.example/' }, PERMISSION_MODES.STRICT, { trustedDomains: ['other.example'] }).needsApproval, true);
  // A blank tab sends nothing anywhere, and the other modes open pages without asking.
  assert.equal(verdict({}, PERMISSION_MODES.STRICT).allow, true);
  assert.equal(verdict({ url: 'https://other.example/' }, PERMISSION_MODES.BALANCED).allow, true);
  assert.equal(verdict({ url: 'https://other.example/' }, PERMISSION_MODES.AUTOPILOT).allow, true);
});

test('bookmarks and downloads are reads that the current tab\'s blocklist does not affect', () => {
  for (const tool of ['bookmarks_search', 'downloads']) {
    const v = evaluatePermission({
      tool,
      url: 'https://bank.example.com/',
      settings: { permissionMode: PERMISSION_MODES.STRICT, blockedDomains: ['bank.example.com'] },
    });
    assert.equal(v.allow, true, tool);
  }
});

test('an app the user turned off gets a message telling the agent to stop and tell the user', async () => {
  const { appAccessError } = await import('../extension/shared/permissions.js');
  assert.equal(appAccessError('Claude Code', { blockedApps: [] }), '');
  assert.equal(appAccessError('', { blockedApps: [''] }), '', 'an unnamed app is never matched');
  const msg = appAccessError('Cursor', { blockedApps: ['Cursor'] });
  assert.match(msg, /turned off Brisktab for Cursor/);
  assert.match(msg, /Don't retry: tell the user/);
});

test('a call that would open a site the user blocked is refused, whichever tool would open it', async () => {
  const { destinationUrls } = await import('../extension/background/tool-executor.js');
  const settings = { permissionMode: PERMISSION_MODES.AUTOPILOT, blockedDomains: ['chrome://*', '*.bank.example'] };
  const from = 'https://news.example/';
  const calls = [
    ['tab_create', { url: 'my.bank.example/login' }],
    ['navigate', { url: 'https://bank.example/' }],
    ['batch_actions', { actions: [{ action: 'click', selector: '#a' }, { action: 'navigate', url: 'my.bank.example' }, { action: 'click', selector: '#b' }] }],
  ];
  for (const [tool, args] of calls) {
    const v = evaluatePermission({ tool, url: from, settings, destinations: destinationUrls(tool, args) });
    assert.equal(v.allow, false, tool);
    assert.equal(v.needsApproval, false, tool);
    assert.match(v.reason, /^The user blocked (my\.)?bank\.example in Brisktab \(rule "\*\.bank\.example"\), so Brisktab won't open it\. Don't try/, tool);
  }
  // Allowed destinations, back/forward/reload and Chrome's own pages (Chrome guards those) go ahead.
  for (const [tool, args] of [
    ['navigate', { url: 'https://news.example/next' }],
    ['navigate', { url: 'back' }],
    ['tab_create', { url: 'chrome://downloads' }],
    ['tab_create', {}],
  ]) {
    const v = evaluatePermission({ tool, url: from, settings, destinations: destinationUrls(tool, args) });
    assert.equal(v.allow, true, `${tool} ${JSON.stringify(args)}`);
  }
});

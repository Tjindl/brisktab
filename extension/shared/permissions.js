import { PERMISSION_MODES } from './constants.js';

const READ_ONLY_TOOLS = new Set([
  'tabs_list',
  'tab_focus',
  'read_page',
  'read_tabs_batch',
  'extract_text',
  'find_elements',
  'wait_for',
  'screenshot',
  'inspect_console',
  'inspect_network',
  'scroll',
  'resize_window',
  'record_gif',
  'bookmarks_search',
  'downloads',
]);

/** Tools that read browser data, and the optional Chrome permission each needs (granted on first use). */
export const OPTIONAL_PERMISSION_FOR = {
  history_search: 'history',
  bookmarks_search: 'bookmarks',
  downloads: 'downloads',
};

/**
 * History can reveal everything a person has done online, so every search needs the person's OK,
 * in every mode, with no "always allow".
 */
export const ALWAYS_ASK_TOOLS = new Set(['history_search']);

/** Tools that don't act on a page, so the current tab's domain rules don't apply to them. */
export const TABLESS_TOOLS = new Set(['tabs_list', 'tab_focus', 'tab_create', 'tab_close', ...Object.keys(OPTIONAL_PERMISSION_FOR)]);

const NAVIGATE_TOOLS = new Set(['navigate', 'tab_create', 'tab_close']);

const ELEVATED_TOOLS = new Set(['execute_js', 'cdp_command']);

export function classifyToolRisk(tool) {
  if (READ_ONLY_TOOLS.has(tool)) return 'read';
  if (NAVIGATE_TOOLS.has(tool)) return 'navigate';
  if (ELEVATED_TOOLS.has(tool)) return 'elevated';
  return 'interact';
}

export function extractHostname(url) {
  if (!url) return '';
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'chrome:' || parsed.protocol === 'chrome-extension:' || parsed.protocol === 'about:') {
      return `${parsed.protocol}//${parsed.hostname || parsed.pathname}`;
    }
    return parsed.hostname.toLowerCase();
  } catch {
    return '';
  }
}

export function matchesDomainPattern(urlOrHost, pattern) {
  if (!pattern || !urlOrHost) return false;
  const p = pattern.trim().toLowerCase();
  if (!p) return false;

  const targetFull = urlOrHost.toLowerCase();
  const host = extractHostname(urlOrHost) || targetFull;

  if (p.includes('://')) {
    const regex = new RegExp('^' + p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
    return regex.test(targetFull);
  }

  if (p.startsWith('*.')) {
    const suffix = p.slice(2);
    return host === suffix || host.endsWith('.' + suffix);
  }

  if (p.includes('*')) {
    const regex = new RegExp('^' + p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
    return regex.test(host);
  }

  return host === p;
}

export function isRestrictedChromeUrl(url) {
  if (!url) return false;
  return (
    url.startsWith('chrome://') ||
    url.startsWith('chrome-extension://') ||
    url.startsWith('edge://') ||
    url.startsWith('devtools://') ||
    url.startsWith('https://chromewebstore.google.com')
  );
}

/**
 * The user can turn Brisktab off for one AI app in the side panel. Apps report their own names
 * (MCP clientInfo), so this separates the user's apps; it isn't a lock against other programs.
 * Returns the message for the agent, or '' if the app may act.
 */
export function appAccessError(appName, settings) {
  if (!appName || !(settings?.blockedApps || []).includes(appName)) return '';
  return (
    `The user turned off Brisktab for ${appName}, so ${appName} can't use Chrome. Don't retry: tell the user. ` +
    'They can turn it back on in the Brisktab side panel, under Settings, AI apps.'
  );
}

/**
 * Evaluate whether an agent tool call is permitted, blocked, or requires live user approval.
 * Default mode is AUTOPILOT so the agent can browse, click, type, and interact seamlessly
 * without interrupting the user with permission popups.
 */
export function evaluatePermission({ tool, url = '', settings }) {
  if (settings?.paused) {
    return {
      allow: false,
      needsApproval: false,
      reason:
        "The user paused Brisktab, so nothing can be done in Chrome right now. Don't retry: tell the user, and continue " +
        'once they resume it (the Resume button in the Brisktab side panel, or Alt+Shift+P).',
      domain: extractHostname(url),
    };
  }

  const domain = extractHostname(url);
  const risk = classifyToolRisk(tool);

  if (ALWAYS_ASK_TOOLS.has(tool)) {
    return { allow: false, needsApproval: true, alwaysAsk: true, reason: 'Searching your history needs your OK every time.', domain: '' };
  }

  // Tab management and browser-data tools never get blocked by the current tab's URL
  if (TABLESS_TOOLS.has(tool)) {
    return { allow: true, needsApproval: false, reason: 'tab_management', domain: OPTIONAL_PERMISSION_FOR[tool] ? '' : domain };
  }

  // Enforce explicit user domain blocklist
  const blocked = settings?.blockedDomains || [];
  for (const pattern of blocked) {
    if (url && matchesDomainPattern(url, pattern)) {
      // Allow navigating AWAY from chrome://newtab or chrome://extensions to a normal URL!
      if (tool === 'navigate') break;
      // Chrome itself keeps extensions off its own pages; the built-in rules only say so early.
      if (isRestrictedChromeUrl(url)) {
        return {
          allow: false,
          needsApproval: false,
          reason: `Chrome doesn't let extensions read or act on ${url} (Chrome's own pages, other extensions and the Chrome Web Store are off-limits), so ${tool} can't run here. Use a normal web page, or ask the user to do this step.`,
          domain,
        };
      }
      return {
        allow: false,
        needsApproval: false,
        reason: `The user blocked ${domain || url} in Brisktab (rule "${pattern}"), so Brisktab can't read or act on this page. Don't try to reach it another way: tell the user if you need it.`,
        domain,
      };
    }
  }

  const mode = settings?.permissionMode || PERMISSION_MODES.AUTOPILOT;
  const trusted = settings?.trustedDomains || [];
  const isTrusted = url ? trusted.some((pat) => matchesDomainPattern(url, pat)) : false;

  if (mode === PERMISSION_MODES.AUTOPILOT) {
    return { allow: true, needsApproval: false, reason: 'autopilot', domain };
  }

  if (mode === PERMISSION_MODES.BALANCED) {
    if (risk === 'read' || risk === 'navigate' || isTrusted) {
      return { allow: true, needsApproval: false, reason: isTrusted ? 'trusted_domain' : 'balanced_read', domain };
    }
    return {
      allow: false,
      needsApproval: true,
      reason: `Balanced mode requires approval for "${tool}" on untrusted domain "${domain || 'current page'}".`,
      domain,
    };
  }

  if (risk === 'read') {
    return { allow: true, needsApproval: false, reason: 'strict_read', domain };
  }

  return {
    allow: false,
    needsApproval: true,
    reason: `Strict mode requires approval for "${tool}" on "${domain || 'current page'}".`,
    domain,
  };
}

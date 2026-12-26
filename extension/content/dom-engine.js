/**
 * Brisktab DOM Engine v1.1.0 (lazily injected on demand into target tabs).
 *
 * Highlights:
 * - Pierces open Shadow DOMs AND same-origin iframes seamlessly.
 * - Compact stable refs (e1, e2, ...) stored via WeakRef (zero memory leak).
 * - Automatic <input type="password"> masking.
 * - Framework-safe native value setters for React / Vue / Angular / Svelte.
 * - Smart ARIA combobox/listbox support in performSelect.
 * - Smooth Brisktab visual click ripple & subtle floating active-control pill.
 * - Shadow-isolated Set-of-Marks (SoM) overlay for pinpoint vision targeting.
 */
(() => {
  // Keep in sync with ENGINE_VERSION in background/tool-executor.js (a mismatch forces re-injection).
  const ENGINE_VERSION = '1.12.0';
  if (window.__BT_DOM_ENGINE__?.version === ENGINE_VERSION) return;

  // Page dialogs (see page-monitor.js, which asks here before showing one). A dialog that opens
  // during a Brisktab action, or just after one, is answered here: as handle_dialog asked, else
  // OK for an alert and Cancel for confirm and prompt (Cancel changes nothing). The action's
  // result says what the page asked. Other dialogs are left to the user; Brisktab is told.
  const DIALOG_GRACE_MS = 1500;
  const dialogs = { plan: null, seen: [], busy: 0, lastActionEnd: 0, holdUntil: 0 };
  const tellWorker = (msg) => {
    try {
      chrome.runtime.sendMessage(msg).catch(() => {});
    } catch {
      // the extension was reloaded: this copy of the engine is orphaned
    }
  };
  const onDialogAsk = (e) => {
    let d;
    try {
      d = JSON.parse(e.detail);
    } catch {
      return;
    }
    if (!d || !['alert', 'confirm', 'prompt'].includes(d.type)) return;
    const plan = dialogs.plan && dialogs.plan.until > Date.now() ? dialogs.plan : null;
    const duringAction = dialogs.busy > 0 || Date.now() < dialogs.holdUntil || Date.now() - dialogs.lastActionEnd < DIALOG_GRACE_MS;
    if (!plan && !duringAction) {
      tellWorker({ type: 'bt_dialog_opened', dialog: { type: d.type, message: d.message } });
      return;
    }
    dialogs.plan = null; // one handle_dialog answers one dialog
    const accept = plan ? !!plan.accept : d.type === 'alert';
    const promptText = d.type === 'prompt' && accept ? String(plan?.promptText ?? d.defaultValue ?? '') : undefined;
    dialogs.seen.push({ type: d.type, message: d.message, accept, promptText, asked: !!plan });
    if (dialogs.seen.length > 10) dialogs.seen.shift();
    document.dispatchEvent(new CustomEvent('__bt_dialog_answer__', { detail: JSON.stringify({ handled: true, accept, promptText }) }));
  };
  const onDialogClosed = () => tellWorker({ type: 'bt_dialog_closed' });
  // A newer engine replaces an older one in the same world: only one may answer.
  window.__BT_DIALOG_LISTENERS__?.forEach(([name, fn]) => document.removeEventListener(name, fn));
  window.__BT_DIALOG_LISTENERS__ = [
    ['__bt_dialog_ask__', onDialogAsk],
    ['__bt_dialog_closed__', onDialogClosed],
  ];
  window.__BT_DIALOG_LISTENERS__.forEach(([name, fn]) => document.addEventListener(name, fn));

  const dialogControl = {
    begin() {
      dialogs.busy++;
    },
    end() {
      dialogs.busy = Math.max(0, dialogs.busy - 1);
      dialogs.lastActionEnd = Date.now();
    },
    take() {
      return dialogs.seen.splice(0);
    },
  };
  /** While the agent's own code runs (execute_js), its dialogs count as an action's. */
  function holdDialogs({ ms = 0 } = {}) {
    dialogs.holdUntil = ms ? Date.now() + ms : 0;
    return { held: !!ms };
  }
  function setDialogPlan({ accept, prompt_text, ttl_ms = 60000 } = {}) {
    dialogs.plan = { accept: !!accept, promptText: prompt_text, until: Date.now() + ttl_ms };
    return { armed: true };
  }

  const refMap = new Map();
  let refSeq = 0;
  let activeIndicatorTimer = null;

  const INTERACTIVE_TAGS = new Set([
    'A',
    'BUTTON',
    'INPUT',
    'TEXTAREA',
    'SELECT',
    'OPTION',
    'SUMMARY',
    'DETAILS',
    'LABEL',
  ]);

  const INTERACTIVE_ROLES = new Set([
    'button',
    'link',
    'textbox',
    'searchbox',
    'combobox',
    'listbox',
    'option',
    'checkbox',
    'radio',
    'switch',
    'tab',
    'menuitem',
    'menuitemcheckbox',
    'menuitemradio',
    'slider',
    'spinbutton',
    'treeitem',
  ]);

  const LANDMARK_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'MAIN', 'NAV', 'DIALOG', 'FORM']);
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'PATH', 'META', 'LINK', 'HEAD', 'TEMPLATE']);

  function cleanText(str, maxLen = 140) {
    if (!str) return '';
    const collapsed = String(str).replace(/\s+/g, ' ').trim();
    return collapsed.length > maxLen ? collapsed.slice(0, maxLen) + '…' : collapsed;
  }

  function getStyle(el) {
    return el.ownerDocument.defaultView.getComputedStyle(el);
  }

  function isVisible(el, rect, style) {
    if (!el || el.nodeType !== 1) return false;
    if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
    style = style || getStyle(el);
    const isStyledToggle = el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio');
    if (
      !style ||
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      (Number(style.opacity) === 0 && !isStyledToggle)
    ) {
      return false;
    }
    const r = rect || el.getBoundingClientRect();
    if (r.width < 1 && r.height < 1) return false;
    return true;
  }

  function isInteractive(el, style) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName;
    if (tag === 'INPUT' && el.type === 'hidden') return false;
    if (INTERACTIVE_TAGS.has(tag)) {
      if (tag === 'A' && !el.hasAttribute('href') && !el.onclick && !el.getAttribute('role')) return false;
      if (tag === 'LABEL') return false;
      return true;
    }
    const role = (el.getAttribute('role') || '').toLowerCase();
    if (INTERACTIVE_ROLES.has(role)) return true;
    if (el.isContentEditable) return true;
    const tabIdx = el.getAttribute('tabindex');
    if (tabIdx !== null && tabIdx !== '-1') return true;
    if (typeof el.onclick === 'function' || el.hasAttribute('onclick')) return true;
    if (el.getAttribute('draggable') === 'true') return true;
    style = style || getStyle(el);
    if (
      style &&
      style.cursor === 'pointer' &&
      !el.closest('a[href], button, [role="button"], [role="link"]') &&
      cleanText(el.textContent, 80).length > 0 &&
      el.children.length <= 3
    ) {
      return true;
    }
    return false;
  }

  function inferRole(el) {
    const explicit = (el.getAttribute('role') || '').toLowerCase();
    if (explicit) return explicit;
    const tag = el.tagName;
    if (tag === 'A') return 'link';
    if (tag === 'BUTTON') return 'button';
    if (tag === 'TEXTAREA') return 'textbox';
    if (tag === 'SELECT') return 'combobox';
    if (tag === 'INPUT') {
      const t = (el.type || 'text').toLowerCase();
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      if (t === 'submit' || t === 'button' || t === 'reset') return 'button';
      if (t === 'search') return 'searchbox';
      if (t === 'range') return 'slider';
      if (t === 'file') return 'file-upload';
      return 'textbox';
    }
    if (/^H[1-6]$/.test(tag)) return `heading(${tag[1]})`;
    if (el.isContentEditable) return 'textbox';
    return tag.toLowerCase();
  }

  function computeAccessibleName(el) {
    const ariaLabel = el.getAttribute('aria-label');
    if (ariaLabel) return cleanText(ariaLabel);

    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const doc = el.ownerDocument;
      const parts = labelledBy
        .split(/\s+/)
        .map((id) => doc.getElementById(id)?.textContent || '')
        .filter(Boolean);
      if (parts.length > 0) return cleanText(parts.join(' '));
    }

    if (el.id && el.ownerDocument) {
      const label = el.ownerDocument.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (label) return cleanText(label.textContent);
    }

    if (el.closest) {
      const parentLabel = el.closest('label');
      if (parentLabel && parentLabel !== el) {
        const cloneText = cleanText(parentLabel.textContent);
        if (cloneText) return cloneText;
      }
    }

    if (el.tagName === 'INPUT') {
      if (el.type === 'submit' || el.type === 'button' || el.type === 'reset') {
        return cleanText(el.value || el.title || el.name || el.type);
      }
      return cleanText(el.placeholder || el.title || el.name || el.getAttribute('autocomplete') || '');
    }

    if (el.tagName === 'SELECT' || el.tagName === 'TEXTAREA') {
      return cleanText(el.title || el.getAttribute('placeholder') || el.name || '');
    }

    if (el.tagName === 'IMG') {
      return cleanText(el.alt || el.title || '');
    }

    const title = el.getAttribute('title');
    if (el.isContentEditable) {
      const hint = el.getAttribute('aria-placeholder') || el.getAttribute('data-placeholder') || el.getAttribute('placeholder');
      if (hint) return cleanText(hint);
    }
    const text = cleanText(el.innerText || el.textContent || '');
    return text || cleanText(title || '');
  }

  // Fields whose value never leaves the page: passwords, one-time codes, card details. Sites mark
  // them with type=password or the standard autocomplete tokens (which password managers rely on).
  const SECRET_AUTOCOMPLETE = /(^|\s)(current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp|cc-exp-month|cc-exp-year)(\s|$)/i;
  function isSecretField(el) {
    if (!el || (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA')) return false;
    return String(el.type || '').toLowerCase() === 'password' || SECRET_AUTOCOMPLETE.test(el.getAttribute('autocomplete') || '');
  }

  /** After trusted typing: was the focused field a secret one (so the text isn't logged)? */
  function focusedIsSecret() {
    return { secret: isSecretField(deepActiveElement()) };
  }

  function getElementValue(el) {
    if (isSecretField(el)) return el.value ? '••••••' : '';
    if (el.tagName === 'INPUT') {
      const t = (el.type || 'text').toLowerCase();
      if (t === 'checkbox' || t === 'radio' || t === 'submit' || t === 'button') return undefined;
      return cleanText(el.value, 120);
    }
    if (el.tagName === 'TEXTAREA') return cleanText(el.value, 120);
    if (el.tagName === 'SELECT') {
      const opt = el.selectedOptions?.[0];
      return cleanText(opt?.textContent || el.value, 80);
    }
    if (el.isContentEditable) return cleanText(el.textContent, 120);
    return undefined;
  }

  function makeStableKey(el, role, name, frameIndex) {
    const id = el.id ? `#${el.id}` : '';
    const testId = el.getAttribute('data-testid') || el.getAttribute('name') || '';
    const href = el.tagName === 'A' ? (el.getAttribute('href') || '').slice(0, 60) : '';
    return `${frameIndex}|${role}|${id}|${testId}|${name.slice(0, 50)}|${href}`;
  }

  function assignRef(el, frameIndex) {
    const existing = el.__btRef;
    if (existing && refMap.has(existing)) {
      const entry = refMap.get(existing);
      if (entry.weak.deref() === el) return existing;
    }
    const ref = `e${++refSeq}`;
    el.__btRef = ref;
    refMap.set(ref, { weak: new WeakRef(el), frameIndex });
    return ref;
  }

  const hasTarget = (t) => !!(t && (t.ref || t.selector || t.target_text));

  const norm = (str) => String(str || '').replace(/\s+/g, ' ').trim().toLowerCase();

  /**
   * Find the element a person would mean by "the X button": score every candidate in a compact
   * snapshot (interactive controls plus text-bearing elements, dialogs first) by how well its
   * accessible name / placeholder / value matches. Exact > prefix > whole word > substring;
   * interactive, enabled, on-screen elements win ties. Returns the element plus how sure we are.
   */
  function matchByText(query, role = '') {
    const q = norm(query);
    if (!q) throw new Error('target_text is empty');
    const wantRole = norm(role);
    const snap = captureSnapshot({ mode: 'compact' });
    const vpH = window.innerHeight;
    const vpW = window.innerWidth;
    const wordRx = new RegExp(`(^|\\W)${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\W|$)`);
    const scored = [];
    for (const it of snap.elements) {
      if (wantRole && !norm(it.role).startsWith(wantRole)) continue;
      const fields = [norm(it.name), norm(it.placeholder), norm(it.value)];
      let best = 0;
      for (const f of fields) {
        if (!f) continue;
        if (f === q) best = Math.max(best, 100);
        else if (f.startsWith(q)) best = Math.max(best, 70 - Math.min(20, (f.length - q.length) / 4));
        else if (wordRx.test(f)) best = Math.max(best, 55 - Math.min(20, (f.length - q.length) / 6));
        else if (f.includes(q)) best = Math.max(best, 35);
      }
      if (!best) continue;
      if (it.interactive) best += 15;
      if (it.disabled) best -= 40;
      const r = it.rect;
      if (r && r.y + r.h > 0 && r.y < vpH && r.x + r.w > 0 && r.x < vpW) best += 8;
      scored.push({ it, score: best });
    }
    if (!scored.length) {
      const words = q.split(' ').filter((w) => w.length > 2);
      const near = snap.elements
        .filter((e) => e.interactive && e.name && words.some((w) => norm(e.name).includes(w)))
        .slice(0, 5)
        .map((e) => `"${e.name}"`);
      throw new Error(
        `No element matches text "${query}"${wantRole ? ` with role ${role}` : ''}.` +
          (near.length ? ` Similar: ${near.join(', ')}.` : ' Call find_elements or read_page to see what is on the page.')
      );
    }
    // Stable sort keeps document order (dialogs first) among equal scores.
    scored.sort((a, b) => b.score - a.score);
    const top = scored[0];
    const ties = scored.filter((s) => s.score === top.score).length;
    const el = refMap.get(top.it.ref)?.weak?.deref() || null;
    if (!el) throw new Error(`Element for text "${query}" is not targetable; use its ref from read_page.`);
    return { el, name: top.it.name, matches: scored.length, ambiguous: ties > 1 ? ties : 0 };
  }

  // Last text match, reported back in action results so the agent can spot a wrong guess.
  let lastTextMatch = null;

  function resolveTarget({ ref, selector, target_text, target_role }) {
    lastTextMatch = null;
    if (target_text && !ref && !selector) {
      const m = matchByText(target_text, target_role);
      lastTextMatch = { matched: m.name, ambiguous: m.ambiguous || undefined };
      return m.el;
    }
    if (ref) {
      const entry = refMap.get(ref);
      const el = entry?.weak?.deref();
      if (el && el.isConnected) return el;
      throw new Error(`Element ref "${ref}" is stale or detached. Call read_page to refresh refs.`);
    }
    if (selector) {
      const found = deepQuerySelector(document, selector);
      if (found) return found;
      throw new Error(`No element matched selector "${selector}"`);
    }
    throw new Error('Provide a ref, selector, or target_text');
  }

  function deepQuerySelector(root, selector) {
    let fallback = null;
    try {
      const matches = root.querySelectorAll(selector);
      for (const m of matches) {
        if (!fallback) fallback = m;
        if (isVisible(m)) return m;
      }
    } catch {
      return null;
    }
    const all = root.querySelectorAll('*');
    for (const node of all) {
      if (node.shadowRoot) {
        const hit = deepQuerySelector(node.shadowRoot, selector);
        if (hit && isVisible(hit)) return hit;
        if (hit && !fallback) fallback = hit;
      }
      if (node.tagName === 'IFRAME') {
        try {
          if (node.contentDocument) {
            const hit = deepQuerySelector(node.contentDocument, selector);
            if (hit && isVisible(hit)) return hit;
            if (hit && !fallback) fallback = hit;
          }
        } catch {
          // cross-origin iframe
        }
      }
    }
    return fallback;
  }

  /**
   * Signature Brisktab floating capsule + subtle ambient viewport edge glow.
   * Uses pure DOM API (zero innerHTML) so it works on strict Trusted Types CSP sites (WhatsApp, Gmail, Docs).
   */
  function showActiveIndicator(statusText = 'Brisktab active', enabled = true) {
    if (!enabled) return;
    try {
      let host = document.getElementById('__bt_active_banner__');
      if (!host) {
        host = document.createElement('div');
        host.id = '__bt_active_banner__';
        host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483646;';
        const shadow = host.attachShadow({ mode: 'open' });

        const style = document.createElement('style');
        style.textContent = `
          .frame {
            position: fixed; inset: 0;
            border: 2px solid rgba(99, 146, 255, 0.5);
            box-shadow: inset 0 0 32px rgba(79, 140, 255, 0.14), inset 0 0 8px rgba(124, 108, 255, 0.18);
            pointer-events: none; transition: opacity 0.35s cubic-bezier(0.16, 1, 0.3, 1);
          }
          .pill-wrap {
            position: fixed; bottom: 18px; left: 50%; transform: translateX(-50%) translateY(0);
            padding: 1px; border-radius: 999px;
            background: linear-gradient(120deg, rgba(79, 140, 255, 0.85), rgba(167, 139, 250, 0.75), rgba(56, 217, 245, 0.85));
            box-shadow: 0 12px 34px rgba(0, 0, 0, 0.45), 0 0 24px rgba(79, 140, 255, 0.25);
            transition: opacity 0.35s cubic-bezier(0.16, 1, 0.3, 1), transform 0.35s cubic-bezier(0.16, 1, 0.3, 1);
          }
          .pill {
            display: flex; align-items: center; gap: 9px; padding: 7px 15px 7px 11px;
            border-radius: 999px; background: rgba(10, 12, 18, 0.92);
            backdrop-filter: blur(18px); -webkit-backdrop-filter: blur(18px);
            color: #eef2ff; font: 500 12px/1.2 -apple-system, BlinkMacSystemFont, 'Inter', sans-serif;
            white-space: nowrap;
          }
          .orb {
            width: 10px; height: 10px; border-radius: 50%;
            background: radial-gradient(circle at 30% 30%, #38d9f5, #4f8cff 58%, #7c6cff);
            box-shadow: 0 0 12px rgba(79, 140, 255, 0.9);
          }
          .brand {
            font-weight: 650;
            background: linear-gradient(135deg, #93c5fd, #c4b5fd, #67e8f9);
            -webkit-background-clip: text; background-clip: text; color: transparent;
          }
          .sep { width: 3px; height: 3px; border-radius: 50%; background: rgba(255,255,255,0.28); }
        `;

        const frame = document.createElement('div');
        frame.className = 'frame';
        frame.id = 'f';

        const wrap = document.createElement('div');
        wrap.className = 'pill-wrap';
        wrap.id = 'p';

        const pill = document.createElement('div');
        pill.className = 'pill';

        const orb = document.createElement('span');
        orb.className = 'orb';

        const brand = document.createElement('span');
        brand.className = 'brand';
        brand.textContent = 'Brisktab';

        const sep = document.createElement('span');
        sep.className = 'sep';

        const txt = document.createElement('span');
        txt.id = 'txt';

        pill.append(orb, brand, sep, txt);
        wrap.appendChild(pill);
        shadow.append(style, frame, wrap);
        document.documentElement.appendChild(host);
      }

      const shadow = host.shadowRoot;
      const txt = shadow.getElementById('txt');
      const f = shadow.getElementById('f');
      const p = shadow.getElementById('p');
      if (txt) txt.textContent = statusText;
      if (f) f.style.opacity = '1';
      if (p) {
        p.style.opacity = '1';
        p.style.transform = 'translateX(-50%) translateY(0)';
      }

      clearTimeout(activeIndicatorTimer);
      activeIndicatorTimer = setTimeout(() => {
        if (f) f.style.opacity = '0';
        if (p) {
          p.style.opacity = '0';
          p.style.transform = 'translateX(-50%) translateY(8px)';
        }
        setTimeout(() => host?.remove(), 380);
      }, 2400);
    } catch {
      // ignore visual errors
    }
  }

  // Bounds snapshot work on huge pages; the formatter tells the agent when it was hit.
  const MAX_SNAPSHOT_ELEMENTS = 1600;

  function captureSnapshot({ mode = 'interactive', viewport_only = false, selector = '', ref = '' } = {}) {
    const startRoot = ref
      ? resolveTarget({ ref })
      : selector
        ? deepQuerySelector(document, selector)
        : document.body || document.documentElement;
    if (!startRoot) {
      throw new Error(`Snapshot root not found for selector "${selector}"`);
    }

    const elements = [];
    const vpW = window.innerWidth;
    const vpH = window.innerHeight;
    let frameCounter = 0;

    const visitedNodes = new WeakSet();
    let capped = false;

    function walk(node, depth, inShadow, frameIndex, frameOffsetX, frameOffsetY) {
      if (!node || visitedNodes.has(node)) return;
      if (elements.length >= MAX_SNAPSHOT_ELEMENTS) {
        capped = true;
        return;
      }
      visitedNodes.add(node);

      if (node.nodeType === 1) {
        const tag = node.tagName;
        if (SKIP_TAGS.has(tag)) return;
        if (
          node.id === '__bt_som_overlay__' ||
          node.id === '__bt_highlight_overlay__' ||
          node.id === '__bt_active_banner__'
        ) {
          return;
        }

        const rect = node.getBoundingClientRect();
        const style = getStyle(node);
        if (!isVisible(node, rect, style)) return;

        const absLeft = rect.left + frameOffsetX;
        const absTop = rect.top + frameOffsetY;
        const inViewport =
          absLeft + rect.width >= -40 &&
          absLeft <= vpW + 40 &&
          absTop + rect.height >= -40 &&
          absTop <= vpH + 40;

        const interactive = isInteractive(node, style);
        const isHeadingOrLandmark = LANDMARK_TAGS.has(tag);
        const includeInMode =
          interactive ||
          (mode === 'interactive' && /^H[1-3]$/.test(tag)) ||
          (mode === 'compact' && (isHeadingOrLandmark || hasDirectMeaningfulText(node))) ||
          (mode === 'full' && (isHeadingOrLandmark || hasDirectMeaningfulText(node) || node.getAttribute('role')));

        if (includeInMode && (!viewport_only || inViewport)) {
          const role = inferRole(node);
          const name = computeAccessibleName(node);
          const value = getElementValue(node);
          const shouldEmit = interactive || name.length > 0 || (value !== undefined && value !== '');

          if (shouldEmit) {
            const ref = interactive || mode === 'compact' ? assignRef(node, frameIndex) : `n${elements.length + 1}`;
            const item = {
              ref,
              role,
              tag: tag.toLowerCase(),
              name,
              depth: Math.min(depth, 4),
              interactive,
              inShadow,
              frameIndex,
              stableKey: makeStableKey(node, role, name, frameIndex),
              rect: {
                x: Math.round(absLeft),
                y: Math.round(absTop),
                w: Math.round(rect.width),
                h: Math.round(rect.height),
              },
            };
            if (value !== undefined && value !== '') item.value = value;
            if (node.placeholder && node.placeholder !== name) item.placeholder = cleanText(node.placeholder, 60);
            if (node.type === 'checkbox' || node.type === 'radio') item.checked = !!node.checked;
            if (node.getAttribute('aria-checked') !== null) {
              item.checked = node.getAttribute('aria-checked') === 'true';
            }
            if (node.disabled || node.getAttribute('aria-disabled') === 'true') item.disabled = true;
            if (node.getAttribute('aria-expanded') !== null) {
              item.expanded = node.getAttribute('aria-expanded') === 'true';
            }
            if (node.getAttribute('aria-selected') === 'true') item.selected = true;
            if (node.getAttribute('draggable') === 'true') item.draggable = true;
            if (tag === 'INPUT' && node.type === 'file') {
              if (node.multiple) item.multiple = true;
              if (node.accept) item.accept = cleanText(node.accept, 60);
              if (node.files?.length) item.value = Array.from(node.files, (f) => f.name).join(', ');
            }
            if (document.activeElement === node) item.focused = true;
            if (tag === 'A' && node.getAttribute('href')) {
              const href = node.getAttribute('href');
              if (!href.startsWith('javascript:')) item.href = href.slice(0, 120);
            }

            elements.push(item);
          }
        }

        if (node.shadowRoot) {
          for (const child of node.shadowRoot.children) {
            walk(child, depth + 1, true, frameIndex, frameOffsetX, frameOffsetY);
          }
        }

        if (tag === 'IFRAME') {
          try {
            const doc = node.contentDocument;
            if (doc?.body) {
              const nextFrame = ++frameCounter;
              for (const child of doc.body.children) {
                walk(child, depth + 1, inShadow, nextFrame, absLeft, absTop);
              }
            }
          } catch {
            // cross-origin iframe
          }
          return;
        }

        for (const child of node.children) {
          walk(child, interactive ? depth + 1 : depth, inShadow, frameIndex, frameOffsetX, frameOffsetY);
        }
      }
    }

    function hasDirectMeaningfulText(el) {
      for (const child of el.childNodes) {
        if (child.nodeType === 3 && child.nodeValue.trim().length >= 3) return true;
      }
      return false;
    }

    // Prioritize visible dialogs/modals (e.g. Gmail Compose, popovers) before huge background lists!
    if (!selector && !ref) {
      const dialogs = document.querySelectorAll('[role="dialog"], dialog[open], [aria-modal="true"]');
      for (const dlg of dialogs) {
        if (isVisible(dlg)) {
          walk(dlg, 0, false, 0, 0, 0);
        }
      }
    }
    walk(startRoot, 0, false, 0, 0, 0);

    return {
      url: location.href,
      title: document.title,
      mode,
      viewport: { width: vpW, height: vpH },
      scroll: {
        x: Math.round(window.scrollX),
        y: Math.round(window.scrollY),
        maxY: Math.max(0, Math.round(document.documentElement.scrollHeight - vpH)),
      },
      elements,
      capped: capped ? MAX_SNAPSHOT_ELEMENTS : undefined,
    };
  }

  function extractText({ selector = '', max_chars = 16000 } = {}) {
    const root =
      (selector && deepQuerySelector(document, selector)) ||
      document.querySelector('main, article, [role="main"]') ||
      document.body;

    if (!root) return { title: document.title, url: location.href, text: '' };

    const noiseTags = new Set(['NAV', 'ASIDE', 'FOOTER', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'IFRAME']);
    const lines = [`# ${document.title || location.href}`, `URL: ${location.href}`, ''];

    function visit(node) {
      if (!node) return;
      if (node.nodeType === 3) {
        const t = node.nodeValue.replace(/\s+/g, ' ').trim();
        if (t) lines.push(t);
        return;
      }
      if (node.nodeType !== 1) return;
      if (
        node.id === '__bt_som_overlay__' ||
        node.id === '__bt_highlight_overlay__' ||
        node.id === '__bt_active_banner__'
      ) {
        return;
      }
      const tag = node.tagName;
      if (noiseTags.has(tag)) return;
      if (node.hidden || node.getAttribute('aria-hidden') === 'true') return;
      const style = window.getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden') return;

      if (/^H[1-6]$/.test(tag)) {
        const level = '#'.repeat(Number(tag[1]));
        const text = cleanText(node.innerText || node.textContent, 240);
        if (text) lines.push(`\n${level} ${text}\n`);
        return;
      }
      if (tag === 'PRE' || tag === 'CODE') {
        const text = (node.innerText || node.textContent || '').trim();
        if (text) {
          lines.push(tag === 'PRE' ? `\n\`\`\`\n${text.slice(0, 2000)}\n\`\`\`\n` : `\`${text.slice(0, 200)}\``);
        }
        return;
      }
      if (tag === 'LI') {
        const text = cleanText(node.innerText || node.textContent, 300);
        if (text) lines.push(`- ${text}`);
        return;
      }
      if (tag === 'A' && node.getAttribute('href')) {
        const text = cleanText(node.innerText || node.textContent, 120);
        if (text) lines.push(`[${text}](${node.href})`);
        return;
      }
      if (tag === 'TR') {
        const cells = Array.from(node.querySelectorAll('th, td')).map((c) => cleanText(c.textContent, 80));
        if (cells.length > 0) lines.push(`| ${cells.join(' | ')} |`);
        return;
      }

      if (node.shadowRoot) {
        for (const ch of node.shadowRoot.childNodes) visit(ch);
      }
      for (const ch of node.childNodes) visit(ch);
      if (tag === 'P' || tag === 'DIV' || tag === 'SECTION') {
        lines.push('');
      }
    }

    visit(root);
    let out = lines
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    const truncated = out.length > max_chars;
    if (truncated) out = out.slice(0, max_chars) + '\n\n... (truncated)';

    return {
      title: document.title,
      url: location.href,
      text: out,
      chars: out.length,
      truncated,
    };
  }

  function findElements({ query = '', selector = '', role = '', limit = 15 } = {}) {
    const snap = captureSnapshot({ mode: 'compact', viewport_only: false, selector });
    const q = query.trim().toLowerCase();
    const rFilter = role.trim().toLowerCase();

    const scored = [];
    for (const el of snap.elements) {
      if (rFilter && !el.role.toLowerCase().includes(rFilter)) continue;
      if (!q) {
        scored.push({ el, score: el.interactive ? 2 : 1 });
        continue;
      }
      const hay = `${el.name} ${el.placeholder || ''} ${el.value || ''} ${el.role} ${el.href || ''}`.toLowerCase();
      const words = q.split(/\s+/).filter(Boolean);
      const hits = words.filter((w) => hay.includes(w)).length;
      if (!hay.includes(q) && hits < Math.max(1, Math.ceil(words.length * 0.6))) continue;
      let score = hay.includes(q) ? 4 : hits;
      if (el.name.toLowerCase() === q) score += 10;
      else if (el.name.toLowerCase().startsWith(q)) score += 5;
      if (el.interactive) score += 3;
      scored.push({ el, score });
    }

    scored.sort((a, b) => b.score - a.score);
    return {
      total: scored.length,
      matches: scored.slice(0, limit).map((s) => s.el),
    };
  }

  function flashHighlight(el, label = '', enabled = true) {
    if (!enabled || !el) return;
    try {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return;

      const host = document.createElement('div');
      host.id = '__bt_highlight_overlay__';
      host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
      const shadow = host.attachShadow({ mode: 'open' });
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;

      const style = document.createElement('style');
      style.textContent = `
        @keyframes agRipple {
          from { transform: scale(0.4); opacity: 0.95; }
          to { transform: scale(2.2); opacity: 0; }
        }
      `;

      const ring = document.createElement('div');
      ring.style.cssText = `
        position:fixed;left:${Math.max(0, rect.left - 3)}px;top:${Math.max(0, rect.top - 3)}px;
        width:${rect.width + 6}px;height:${rect.height + 6}px;
        border:2px solid #6392ff;border-radius:7px;background:rgba(99,146,255,0.12);
        box-shadow:0 0 0 4px rgba(124,108,255,0.18),0 6px 20px rgba(79,140,255,0.25);
        transition:opacity 0.35s ease;box-sizing:border-box;
      `;
      if (label) {
        const tag = document.createElement('div');
        tag.textContent = label;
        tag.style.cssText = `
          position:absolute;top:-24px;left:0;padding:2px 8px;border-radius:5px;
          background:rgba(13,15,20,0.92);color:#9bc2ff;
          font:600 11px/1.35 -apple-system,BlinkMacSystemFont,'Inter',sans-serif;
          white-space:nowrap;border:1px solid rgba(99,146,255,0.45);
        `;
        ring.appendChild(tag);
      }

      const ripple = document.createElement('div');
      ripple.style.cssText = `
        position:fixed;left:${cx - 12}px;top:${cy - 12}px;width:24px;height:24px;
        border-radius:50%;border:2px solid #38d9f5;background:rgba(56,217,245,0.2);
        animation:agRipple 0.55s ease-out forwards;
      `;

      shadow.append(style, ring, ripple);
      document.documentElement.appendChild(host);
      setTimeout(() => {
        ring.style.opacity = '0';
      }, 460);
      setTimeout(() => host.remove(), 840);
    } catch {
      // ignore highlight errors
    }
  }

  function getTargetCoordinates({ ref, selector, target_text, target_role, x, y }) {
    if (!hasTarget({ ref, selector, target_text }) && typeof x === 'number' && typeof y === 'number') {
      const el = document.elementFromPoint(x, y);
      return { x, y, el };
    }
    let el = resolveTarget({ ref, selector, target_text, target_role });
    el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0 && el.parentElement) {
      el = el.closest('button, a, [role="button"], label') || el.parentElement;
    }
    const r = el.getBoundingClientRect();
    return {
      x: Math.round(r.left + r.width / 2),
      y: Math.round(r.top + r.height / 2),
      el,
      name: computeAccessibleName(el),
      ...(lastTextMatch || {}),
    };
  }

  function deepActiveElement() {
    let el = document.activeElement;
    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
    return el;
  }

  /** Focus a target without clicking it (for trusted key presses). */
  function focusTarget(t) {
    const el = resolveTarget(t);
    el.focus?.({ preventScroll: false });
    return { focused: true, name: computeAccessibleName(el), ...(lastTextMatch || {}) };
  }

  /**
   * Select everything in the focused field so a following trusted Backspace clears it. Done
   * in-page because Chrome on macOS ignores Cmd+A from CDP key events.
   */
  function selectFocusedContents() {
    const el = deepActiveElement();
    if (!el || el === document.body) return { hadContent: false };
    if (typeof el.select === 'function' && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) {
      const had = String(el.value || '').length > 0;
      el.select();
      return { hadContent: had };
    }
    const host = el.isContentEditable ? el.closest('[contenteditable="true"], [contenteditable=""]') || el : null;
    if (!host) return { hadContent: false };
    const had = (host.textContent || '').length > 0;
    const range = document.createRange();
    range.selectNodeContents(host);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    return { hadContent: had };
  }

  function performClick({
    ref,
    selector,
    target_text,
    target_role,
    x,
    y,
    button = 'left',
    click_count = 1,
    hover_only = false,
    highlight = true,
    banner = true,
  }) {
    const target = getTargetCoordinates({ ref, selector, target_text, target_role, x, y });
    const el = target.el;
    if (!el) throw new Error(`No element found at (${target.x}, ${target.y})`);
    const textMatch = lastTextMatch;

    const label = computeAccessibleName(el);
    showActiveIndicator(
      hover_only ? `Hovering ${label || ref || 'element'}` : `Clicking ${label || ref || 'element'}`,
      banner
    );
    flashHighlight(el, hover_only ? 'Hover' : `Click ${label ? `"${label.slice(0, 22)}"` : ref || ''}`.trim(), highlight);

    const buttonCode = button === 'right' ? 2 : button === 'middle' ? 1 : 0;
    const init = {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: target.x,
      clientY: target.y,
      button: buttonCode,
      buttons: buttonCode === 0 ? 1 : buttonCode,
      detail: click_count,
    };

    el.dispatchEvent(new PointerEvent('pointerover', init));
    el.dispatchEvent(new MouseEvent('mouseover', init));
    el.dispatchEvent(new PointerEvent('pointerenter', { ...init, bubbles: false }));
    el.dispatchEvent(new MouseEvent('mouseenter', { ...init, bubbles: false }));
    el.dispatchEvent(new MouseEvent('mousemove', init));

    if (!hover_only) {
      el.dispatchEvent(new PointerEvent('pointerdown', init));
      el.dispatchEvent(new MouseEvent('mousedown', init));
      if (typeof el.focus === 'function') el.focus({ preventScroll: true });
      el.dispatchEvent(new PointerEvent('pointerup', init));
      el.dispatchEvent(new MouseEvent('mouseup', init));

      if (button === 'right') {
        el.dispatchEvent(new MouseEvent('contextmenu', init));
      } else {
        el.click();
        if (click_count >= 2) {
          el.dispatchEvent(new MouseEvent('dblclick', init));
        }
        if (click_count >= 3) {
          if (typeof el.select === 'function' && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) {
            el.select();
          } else {
            const range = document.createRange();
            range.selectNodeContents(el);
            const sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(range);
          }
        }
      }
    }

    return {
      clicked: !hover_only,
      hovered: hover_only,
      x: target.x,
      y: target.y,
      tag: el.tagName?.toLowerCase(),
      name: label,
      ...(textMatch || {}),
    };
  }

  function setNativeValue(el, value) {
    const proto =
      el.tagName === 'TEXTAREA'
        ? HTMLTextAreaElement.prototype
        : el.tagName === 'SELECT'
          ? HTMLSelectElement.prototype
          : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc?.set) {
      desc.set.call(el, value);
    } else {
      el.value = value;
    }
  }

  function performType({ ref, selector, target_text, target_role, text, clear = true, press_enter = false, highlight = true, banner = true }) {
    const el = hasTarget({ ref, selector, target_text })
      ? resolveTarget({ ref, selector, target_text, target_role })
      : document.activeElement;
    const textMatch = lastTextMatch;
    if (!el || el === document.body) {
      throw new Error('No target input element focused or specified.');
    }

    el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
    showActiveIndicator(`Typing into ${computeAccessibleName(el) || el.tagName.toLowerCase()}`, banner);
    flashHighlight(el, `Type ${ref || ''}`.trim(), highlight);
    el.focus();

    if (el.isContentEditable) {
      const nextVal = clear ? text : (el.innerText || '') + text;
      el.innerText = nextVal;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
    } else {
      const nextVal = clear ? text : String(el.value || '') + text;
      setNativeValue(el, nextVal);
      el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: text, inputType: 'insertText' }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }

    if (press_enter) {
      performPressKey({ key: 'Enter', targetEl: el });
    }

    return {
      typed: true,
      tag: el.tagName?.toLowerCase(),
      length: text.length,
      pressedEnter: press_enter,
      ...(isSecretField(el) ? { secret: true } : {}),
      ...(textMatch || {}),
    };
  }

  const SPECIAL_KEY_CODES = {
    Enter: 13,
    Tab: 9,
    Escape: 27,
    Backspace: 8,
    Delete: 46,
    ' ': 32,
    Space: 32,
    ArrowLeft: 37,
    ArrowUp: 38,
    ArrowRight: 39,
    ArrowDown: 40,
    Home: 36,
    End: 35,
    PageUp: 33,
    PageDown: 34,
  };

  function performPressKey({ key, ref, selector, target_text, target_role, repeat = 1, targetEl = null }) {
    const times = Math.max(1, Math.min(100, Number(repeat) || 1));
    if (!targetEl && hasTarget({ ref, selector, target_text })) {
      targetEl = resolveTarget({ ref, selector, target_text, target_role });
      targetEl.focus?.();
    }
    let out;
    for (let i = 0; i < times; i++) out = pressKeyOnce({ key, targetEl });
    if (times > 1) out.repeat = times;
    return out;
  }

  function pressKeyOnce({ key, ref, targetEl = null }) {
    const el = targetEl || (ref ? resolveTarget({ ref }) : document.activeElement || document.body);
    if (ref && typeof el.focus === 'function') el.focus();

    const parts = String(key).split('+');
    const mainKey = parts.pop();
    const mods = new Set(parts.map((m) => m.toLowerCase()));
    const keyCode =
      SPECIAL_KEY_CODES[mainKey] ??
      (mainKey.length === 1 ? mainKey.toUpperCase().charCodeAt(0) : 0);

    const init = {
      key: mainKey,
      code: mainKey.length === 1 ? `Key${mainKey.toUpperCase()}` : mainKey,
      keyCode,
      which: keyCode,
      charCode: mainKey === 'Enter' ? 13 : mainKey.length === 1 ? mainKey.charCodeAt(0) : 0,
      bubbles: true,
      cancelable: true,
      composed: true,
      ctrlKey: mods.has('control') || mods.has('ctrl'),
      metaKey: mods.has('meta') || mods.has('cmd') || mods.has('command'),
      altKey: mods.has('alt') || mods.has('option'),
      shiftKey: mods.has('shift'),
    };

    const downOk = el.dispatchEvent(new KeyboardEvent('keydown', init));
    el.dispatchEvent(new KeyboardEvent('keypress', init));
    el.dispatchEvent(new KeyboardEvent('keyup', init));

    if (mainKey === 'Enter' && downOk && el.form) {
      if (typeof el.form.requestSubmit === 'function') {
        el.form.requestSubmit();
      } else {
        el.form.submit();
      }
    }

    return { pressed: key, target: el.tagName?.toLowerCase() };
  }

  async function performSelect({ ref, selector, target_text, target_role, value, highlight = true, banner = true }) {
    const el = resolveTarget({ ref, selector, target_text, target_role });
    el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
    showActiveIndicator(`Selecting "${value}"`, banner);
    flashHighlight(el, `Select ${ref || ''}`.trim(), highlight);

    if (el.tagName === 'SELECT') {
      const targetLower = String(value).trim().toLowerCase();
      const match = Array.from(el.options).find(
        (o) => o.value.toLowerCase() === targetLower || o.textContent.trim().toLowerCase() === targetLower
      );
      if (!match) {
        const available = Array.from(el.options)
          .slice(0, 12)
          .map((o) => `${o.value} ("${o.textContent.trim()}")`)
          .join(', ');
        throw new Error(`Option "${value}" not found. Available: ${available}`);
      }
      setNativeValue(el, match.value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { selected: match.value, label: match.textContent.trim() };
    }

    if (el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) {
      const wantChecked = String(value).toLowerCase() !== 'false' && value !== '0';
      if (el.checked !== wantChecked) el.click();
      return { checked: el.checked };
    }

    // Custom ARIA combobox / Radix / HeadlessUI dropdown support!
    el.click();
    await new Promise((r) => setTimeout(r, 180));
    const targetLower = String(value).trim().toLowerCase();
    const candidates = Array.from(
      document.querySelectorAll('[role="option"], [role="menuitem"], [role="menuitemradio"], li')
    ).filter((n) => isVisible(n));
    const opt = candidates.find((n) => cleanText(n.textContent, 120).toLowerCase().includes(targetLower));
    if (opt) {
      opt.click();
      return { selected: cleanText(opt.textContent, 120), customAria: true };
    }

    throw new Error(`Could not find selectable option "${value}" on <${el.tagName.toLowerCase()}>.`);
  }

  function scrollableAncestor(el) {
    for (let n = el; n && n !== document.body && n !== document.documentElement; n = n.parentElement) {
      const st = getStyle(n);
      const canY = /(auto|scroll|overlay)/.test(st.overflowY) && n.scrollHeight > n.clientHeight + 1;
      const canX = /(auto|scroll|overlay)/.test(st.overflowX) && n.scrollWidth > n.clientWidth + 1;
      if (canY || canX) return n;
    }
    return null;
  }

  function performScroll({ direction, amount = 600, ref, selector, target_text, target_role, x, y }) {
    const t = { ref, selector, target_text, target_role };
    if (hasTarget(t) && !direction) {
      const el = resolveTarget(t);
      el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
      return { scrolledTo: ref || selector || target_text, scrollY: Math.round(window.scrollY) };
    }
    direction = direction || 'down';

    let container = hasTarget(t) ? resolveTarget(t) : null;
    if (!container && typeof x === 'number' && typeof y === 'number') {
      const hit = document.elementFromPoint(x, y);
      container = hit ? scrollableAncestor(hit) : null;
    }
    const isWindow = !container || container === document.body || container === document.documentElement;

    const delta =
      direction === 'up'
        ? { x: 0, y: -amount }
        : direction === 'down'
          ? { x: 0, y: amount }
          : direction === 'left'
            ? { x: -amount, y: 0 }
            : direction === 'right'
              ? { x: amount, y: 0 }
              : null;

    if (isWindow) {
      if (direction === 'top') window.scrollTo(0, 0);
      else if (direction === 'bottom') window.scrollTo(0, document.documentElement.scrollHeight);
      else if (delta) window.scrollBy(delta.x, delta.y);
      return {
        scrollX: Math.round(window.scrollX),
        scrollY: Math.round(window.scrollY),
        maxY: Math.max(0, Math.round(document.documentElement.scrollHeight - window.innerHeight)),
      };
    } else {
      if (direction === 'top') container.scrollTop = 0;
      else if (direction === 'bottom') container.scrollTop = container.scrollHeight;
      else if (delta) {
        container.scrollLeft += delta.x;
        container.scrollTop += delta.y;
      }
      return {
        scrollX: Math.round(container.scrollLeft),
        scrollY: Math.round(container.scrollTop),
        maxY: Math.max(0, Math.round(container.scrollHeight - container.clientHeight)),
      };
    }
  }

  async function showSoMOverlay() {
    hideSoMOverlay();
    const snap = captureSnapshot({ mode: 'interactive', viewport_only: true });
    const host = document.createElement('div');
    host.id = '__bt_som_overlay__';
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
    const shadow = host.attachShadow({ mode: 'open' });

    const legendLines = [];
    const palette = ['#4f8cff', '#7c6cff', '#10b981', '#f59e0b', '#ec4899'];
    let idx = 0;

    for (const el of snap.elements) {
      if (!el.interactive || !el.rect) continue;
      if (el.rect.w < 4 || el.rect.h < 4) continue;
      const color = palette[idx++ % palette.length];

      const box = document.createElement('div');
      box.style.cssText = `
        position:fixed;
        left:${Math.max(0, el.rect.x)}px;
        top:${Math.max(0, el.rect.y)}px;
        width:${el.rect.w}px;
        height:${el.rect.h}px;
        border:1.5px solid ${color};
        border-radius:4px;
        box-sizing:border-box;
      `;

      const badge = document.createElement('span');
      badge.textContent = el.ref;
      badge.style.cssText = `
        position:absolute;
        top:-15px;
        left:-1px;
        padding:0 5px;
        border-radius:4px;
        background:${color};
        color:#ffffff;
        font:700 10px/15px ui-monospace,SFMono-Regular,Menlo,monospace;
        letter-spacing:0.2px;
        box-shadow:0 2px 6px rgba(0,0,0,0.45);
      `;
      box.appendChild(badge);
      shadow.appendChild(box);
      legendLines.push(`[${el.ref}] ${el.role}${el.name ? ' ' + JSON.stringify(el.name) : ''}`);
      if (idx >= 90) break;
    }

    document.documentElement.appendChild(host);
    // Resolve once the overlay has been painted (two frames), not after a guessed sleep.
    await Promise.race([
      new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
      new Promise((r) => setTimeout(r, 100)),
    ]);
    return {
      count: legendLines.length,
      legend: legendLines.join('\n'),
      width: window.innerWidth,
      height: window.innerHeight,
      hidden: document.visibilityState === 'hidden',
    };
  }

  function hideSoMOverlay() {
    const existing = document.getElementById('__bt_som_overlay__');
    if (existing) existing.remove();
  }

  function checkConditionOnce({ selector = '', text = '', state = 'visible' } = {}) {
    if (selector) {
      const el = deepQuerySelector(document, selector);
      const vis = el ? isVisible(el) : false;
      if (state === 'visible' && vis) return true;
      if (state === 'hidden' && !vis) return true;
      if (state === 'attached' && !!el) return true;
      return false;
    }
    if (text) {
      const hasText = (document.body?.innerText || '').toLowerCase().includes(text.toLowerCase());
      if (state === 'visible' && hasText) return true;
      if (state === 'hidden' && !hasText) return true;
      return false;
    }
    return true;
  }

  // ---------------------------------------------------------------------------
  // Event-driven settle: resolves once the DOM has been quiet for quiet_ms AND no fetch/XHR
  // started in the last few seconds is still in flight (long-polls older than LONG_POLL_MS are
  // ignored). Replaces fixed sleeps, so a no-op action returns in ~quiet_ms and an action that
  // triggers a request waits exactly as long as the request + render takes.
  // ---------------------------------------------------------------------------
  const LONG_POLL_MS = 4000;
  let netStarts = [];
  window.addEventListener('__bt_net', (e) => {
    try {
      netStarts = JSON.parse(e.detail || '[]');
    } catch {
      netStarts = [];
    }
  });

  function isOwnNode(n) {
    return !!n && n.nodeType === 1 && typeof n.id === 'string' && n.id.startsWith('__bt_');
  }

  const SETTLE_OBSERVE = {
    childList: true,
    subtree: true,
    characterData: true,
    attributeFilter: ['aria-expanded', 'aria-hidden', 'aria-busy', 'aria-selected', 'aria-checked', 'hidden', 'open', 'disabled'],
  };
  const isPageChange = (muts) =>
    muts.some((m) => {
      if (isOwnNode(m.target)) return false;
      if (m.type === 'childList') {
        const own = [...m.addedNodes, ...m.removedNodes].every(isOwnNode);
        if (own && (m.addedNodes.length || m.removedNodes.length)) return false;
      }
      return true;
    });

  // A settle owed to a page load. Navigation returns as soon as the page has loaded and arms this;
  // the settle then runs before the next action on the page, counting the quiet time that passed
  // in between (usually the agent's whole think time), so it rarely has to wait at all.
  let owed = null;
  function armSettle({ max_ms = 2000 } = {}) {
    disarmSettle();
    const now = performance.now();
    const o = { since: now, last: now, max_ms };
    o.mo = new MutationObserver((muts) => {
      if (isPageChange(muts)) o.last = performance.now();
    });
    o.mo.observe(document.documentElement, SETTLE_OBSERVE);
    o.onNet = () => (o.last = performance.now());
    window.addEventListener('__bt_net', o.onNet);
    owed = o;
    return { armed: true };
  }
  function disarmSettle() {
    if (!owed) return;
    owed.mo.disconnect();
    window.removeEventListener('__bt_net', owed.onNet);
    owed = null;
  }

  // credit: settle the armed load, counting quiet and the max_ms budget from when it was armed.
  function settle({ quiet_ms = 50, max_ms = 2000, credit = false } = {}) {
    // Take over the armed state before asking the page monitor for in-flight requests: its answer
    // arrives as a __bt_net event, which the armed listener would count as fresh activity.
    const from = credit && owed ? owed : null;
    const lastSeen = from ? from.last : null;
    disarmSettle();
    window.dispatchEvent(new CustomEvent('__bt_net_query'));
    return new Promise((resolve) => {
      const start = performance.now();
      const begin = from ? from.since : start;
      if (from) max_ms = from.max_ms;
      let last = from ? lastSeen : start;
      // A hidden page (covered or minimized window) runs its timers about once a second, so it
      // can't time the quiet window itself. It keeps recording activity, and the service worker,
      // whose timers aren't throttled, polls settleProbe() until the page has been quiet enough.
      if (document.visibilityState === 'hidden') {
        armSettle({ max_ms });
        Object.assign(owed, { since: begin, last, start, quiet_ms });
        resolve({ hidden: true });
        return;
      }
      const mo = new MutationObserver((muts) => {
        if (isPageChange(muts)) last = performance.now();
      });
      mo.observe(document.documentElement, SETTLE_OBSERVE);
      const onNet = () => (last = performance.now());
      window.addEventListener('__bt_net', onNet);
      const tick = () => {
        const now = performance.now();
        const busy = netStarts.some((t) => now - t < LONG_POLL_MS);
        const quiet = !busy && now - last >= quiet_ms;
        if (quiet || now - begin >= max_ms) {
          mo.disconnect();
          window.removeEventListener('__bt_net', onNet);
          resolve({ waitedMs: Math.round(now - start), capped: !quiet });
        } else {
          setTimeout(tick, Math.min(16, quiet_ms));
        }
      };
      // An armed page that has been quiet long enough returns at once.
      if (from) tick();
      else setTimeout(tick, Math.min(16, quiet_ms));
    });
  }

  /** One check of a hidden page's settle (see settle()); disarms once it is done. */
  function settleProbe() {
    const o = owed;
    if (!o?.quiet_ms) return { done: true, waitedMs: 0, capped: false };
    const now = performance.now();
    const busy = netStarts.some((t) => now - t < LONG_POLL_MS);
    const quiet = !busy && now - o.last >= o.quiet_ms;
    if (!quiet && now - o.since < o.max_ms) return { done: false };
    disarmSettle();
    return { done: true, waitedMs: Math.round(now - o.start), capped: !quiet };
  }

  function viewportInfo() {
    return { width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio || 1, hidden: document.visibilityState === 'hidden' };
  }

  function resolvePoint({ ref, selector, target_text, target_role, x, y }) {
    if (hasTarget({ ref, selector, target_text })) {
      const t = getTargetCoordinates({ ref, selector, target_text, target_role });
      return { x: t.x, y: t.y, el: t.el };
    }
    if (typeof x === 'number' && typeof y === 'number') {
      return { x, y, el: document.elementFromPoint(x, y) };
    }
    throw new Error('Provide a ref, selector, or x/y coordinates');
  }

  /**
   * Drag from one element/point to another. Fires both pointer/mouse sequences (dnd-kit,
   * react-beautiful-dnd, sliders) and HTML5 drag events with a shared DataTransfer (SortableJS,
   * native draggable="true").
   */
  async function performDrag({ from = {}, to = {}, steps = 8, highlight = true, banner = true }) {
    const a = resolvePoint(from);
    const b = resolvePoint(to);
    if (!a.el) throw new Error(`No element at drag start (${a.x}, ${a.y})`);
    if (!b.el) throw new Error(`No element at drag end (${b.x}, ${b.y})`);
    showActiveIndicator('Dragging', banner);
    flashHighlight(a.el, 'Drag', highlight);

    const base = { bubbles: true, cancelable: true, composed: true, pointerId: 1, isPrimary: true, pointerType: 'mouse' };
    const at = (p, extra = {}) => ({ ...base, clientX: p.x, clientY: p.y, ...extra });
    const frame = () => new Promise((r) => setTimeout(r, 0));

    a.el.dispatchEvent(new PointerEvent('pointerover', at(a)));
    a.el.dispatchEvent(new PointerEvent('pointerdown', at(a, { button: 0, buttons: 1 })));
    a.el.dispatchEvent(new MouseEvent('mousedown', at(a, { button: 0, buttons: 1 })));

    const html5 = a.el.closest?.('[draggable="true"]');
    const dt = new DataTransfer();
    if (html5) html5.dispatchEvent(new DragEvent('dragstart', at(a, { dataTransfer: dt })));

    let over = a.el;
    for (let i = 1; i <= steps; i++) {
      const p = { x: a.x + ((b.x - a.x) * i) / steps, y: a.y + ((b.y - a.y) * i) / steps };
      const hit = document.elementFromPoint(p.x, p.y) || b.el;
      hit.dispatchEvent(new PointerEvent('pointermove', at(p, { buttons: 1 })));
      hit.dispatchEvent(new MouseEvent('mousemove', at(p, { buttons: 1 })));
      if (html5) {
        if (hit !== over) {
          over.dispatchEvent(new DragEvent('dragleave', at(p, { dataTransfer: dt })));
          hit.dispatchEvent(new DragEvent('dragenter', at(p, { dataTransfer: dt })));
          over = hit;
        }
        hit.dispatchEvent(new DragEvent('dragover', at(p, { dataTransfer: dt })));
        html5.dispatchEvent(new DragEvent('drag', at(p, { dataTransfer: dt })));
      }
      await frame();
    }

    const end = document.elementFromPoint(b.x, b.y) || b.el;
    if (html5) {
      end.dispatchEvent(new DragEvent('drop', at(b, { dataTransfer: dt })));
      html5.dispatchEvent(new DragEvent('dragend', at(b, { dataTransfer: dt })));
    }
    end.dispatchEvent(new PointerEvent('pointerup', at(b, { button: 0, buttons: 0 })));
    end.dispatchEvent(new MouseEvent('mouseup', at(b, { button: 0, buttons: 0 })));
    flashHighlight(end, 'Drop', highlight);

    return {
      dragged: true,
      html5: !!html5,
      from: { x: Math.round(a.x), y: Math.round(a.y) },
      to: { x: Math.round(b.x), y: Math.round(b.y), tag: end.tagName?.toLowerCase() },
    };
  }

  function base64ToFile({ name, type, base64 }) {
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new File([bytes], name, { type: type || 'application/octet-stream', lastModified: Date.now() });
  }

  /**
   * Put files into an <input type=file> (via DataTransfer.files, which pages accept as real user
   * selections) or drop them onto a drop zone. No debugger attach needed.
   */
  function performUpload({ ref, selector, target_text, target_role, x, y, files = [], highlight = true, banner = true }) {
    if (!files.length) throw new Error('No files to upload');
    const target = resolvePoint({ ref, selector, target_text, target_role, x, y });
    let el = target.el;
    if (!el) throw new Error('Upload target not found');

    // A label/button wrapping or pointing at a file input counts as the input itself.
    if (!(el.tagName === 'INPUT' && el.type === 'file')) {
      const inner = el.querySelector?.('input[type="file"]') || (el.control?.type === 'file' ? el.control : null);
      if (inner) el = inner;
    }

    const dt = new DataTransfer();
    for (const f of files) dt.items.add(base64ToFile(f));
    showActiveIndicator(`Uploading ${files.length} file${files.length > 1 ? 's' : ''}`, banner);
    flashHighlight(el.tagName === 'INPUT' && el.type === 'file' && !isVisible(el) ? el.parentElement : el, 'Upload', highlight);

    if (el.tagName === 'INPUT' && el.type === 'file') {
      if (!el.multiple && files.length > 1) throw new Error('This file input accepts a single file');
      el.files = dt.files;
      el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      return { uploaded: files.map((f) => f.name), via: 'input' };
    }

    const r = el.getBoundingClientRect();
    const p = { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
    const init = { bubbles: true, cancelable: true, composed: true, dataTransfer: dt, ...p };
    el.dispatchEvent(new DragEvent('dragenter', init));
    el.dispatchEvent(new DragEvent('dragover', init));
    el.dispatchEvent(new DragEvent('drop', init));
    return { uploaded: files.map((f) => f.name), via: 'drop', tag: el.tagName.toLowerCase() };
  }

  window.__BT_DOM_ENGINE__ = {
    version: ENGINE_VERSION,
    dialogControl,
    setDialogPlan,
    holdDialogs,
    captureSnapshot,
    focusTarget,
    selectFocusedContents,
    focusedIsSecret,
    settle,
    armSettle,
    settleProbe,
    viewportInfo,
    performDrag,
    performUpload,
    extractText,
    findElements,
    getTargetCoordinates,
    performClick,
    performType,
    performPressKey,
    performSelect,
    performScroll,
    checkConditionOnce,
    showSoMOverlay,
    hideSoMOverlay,
    showActiveIndicator,
  };
})();

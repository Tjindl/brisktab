/**
 * Lazy, on-demand Chrome DevTools Protocol (CDP) Manager.
 * Only attaches chrome.debugger when explicitly requested (trusted=true or cdp_command),
 * keeping normal browsing 100% free of the yellow Chrome debugging infobar!
 */
// Trusted input keeps the debugger attached through a burst of actions (no re-attach cost
// mid-batch), then detaches once the tab has had no trusted input for this long, which clears
// Chrome's "started debugging this browser" bar without the agent having to ask.
export const AUTO_DETACH_MS = 4000;

export class CdpManager {
  constructor({ autoDetachMs = AUTO_DETACH_MS } = {}) {
    this.attachedTabs = new Set();
    // Tabs attached on purpose via cdp_command stay attached: detaching would silently drop
    // state such as Emulation overrides. Only detach_after or the side panel releases them.
    this.sticky = new Set();
    this.idleTimers = new Map();
    this.autoDetachMs = autoDetachMs;

    const forget = (tabId) => {
      this.attachedTabs.delete(tabId);
      this.sticky.delete(tabId);
      clearTimeout(this.idleTimers.get(tabId));
      this.idleTimers.delete(tabId);
    };
    chrome.debugger.onDetach.addListener((source) => source?.tabId && forget(source.tabId));
    chrome.tabs.onRemoved.addListener(forget);
  }

  /** @returns {Promise<boolean>} true if this call attached (it was not attached before) */
  async ensureAttached(tabId) {
    if (this.attachedTabs.has(tabId)) return false;
    await chrome.debugger.attach({ tabId }, '1.3');
    this.attachedTabs.add(tabId);
    // In a covered or minimized window the page is hidden, and Chrome never acknowledges a
    // dispatched mouse move there, so real input hangs. Focus emulation makes the page act focused
    // and visible while attached (as Playwright and DevTools MCP do); detaching ends it.
    await chrome.debugger
      .sendCommand({ tabId }, 'Emulation.setFocusEmulationEnabled', { enabled: true })
      .catch(() => {});
    return true;
  }

  async sendCommand(tabId, method, params = {}, { sticky = false } = {}) {
    await this.ensureAttached(tabId);
    if (sticky) {
      this.sticky.add(tabId);
      clearTimeout(this.idleTimers.get(tabId));
      this.idleTimers.delete(tabId);
    }
    return chrome.debugger.sendCommand({ tabId }, method, params);
  }

  /** A trusted command is about to run: never auto-detach under it (touch() restarts the countdown). */
  hold(tabId) {
    clearTimeout(this.idleTimers.get(tabId));
    this.idleTimers.delete(tabId);
  }

  /** Mark trusted-input activity: (re)starts the idle countdown to auto-detach. */
  touch(tabId) {
    if (this.sticky.has(tabId) || !this.attachedTabs.has(tabId)) return;
    clearTimeout(this.idleTimers.get(tabId));
    this.idleTimers.set(
      tabId,
      setTimeout(() => {
        this.idleTimers.delete(tabId);
        this.detach(tabId);
      }, this.autoDetachMs)
    );
  }

  async detach(tabId) {
    clearTimeout(this.idleTimers.get(tabId));
    this.idleTimers.delete(tabId);
    this.sticky.delete(tabId);
    if (!this.attachedTabs.has(tabId)) return;
    try {
      await chrome.debugger.detach({ tabId });
    } catch {
      // already detached
    } finally {
      this.attachedTabs.delete(tabId);
    }
  }

  async trustedClick(tabId, x, y, { button = 'left', clickCount = 1, hoverOnly = false } = {}) {
    await this.sendCommand(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
    });
    if (hoverOnly) return;
    for (let i = 1; i <= clickCount; i++) {
      await this.sendCommand(tabId, 'Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x,
        y,
        button,
        clickCount: i,
      });
      await this.sendCommand(tabId, 'Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x,
        y,
        button,
        clickCount: i,
      });
    }
  }

  async trustedDrag(tabId, from, to, { steps = 10 } = {}) {
    const mouse = (type, x, y, extra = {}) =>
      this.sendCommand(tabId, 'Input.dispatchMouseEvent', { type, x, y, button: 'left', ...extra });
    await mouse('mouseMoved', from.x, from.y, { button: 'none' });
    await mouse('mousePressed', from.x, from.y, { buttons: 1, clickCount: 1 });
    for (let i = 1; i <= steps; i++) {
      const x = from.x + ((to.x - from.x) * i) / steps;
      const y = from.y + ((to.y - from.y) * i) / steps;
      await mouse('mouseMoved', x, y, { buttons: 1 });
    }
    await mouse('mouseReleased', to.x, to.y, { buttons: 0, clickCount: 1 });
  }

  /**
   * Type text as real keyboard input. Lines are joined with Shift+Enter: a line break in
   * textareas and rich editors, where a bare Enter would send a chat message or submit a form.
   */
  async trustedType(tabId, text) {
    const lines = String(text).split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].length > 0) {
        await this.sendCommand(tabId, 'Input.insertText', { text: lines[i] });
      }
      if (i < lines.length - 1) {
        await this.trustedKey(tabId, 'Shift+Enter');
      }
    }
  }

  /**
   * Press a key or combo ("Enter", "Shift+Tab", "Control+a") with the fields real keyboards
   * produce: code, keyCode and, for keys that insert something, text. Without text, Enter
   * neither submits forms nor inserts newlines, and keyCode === 13 checks fail.
   */
  async trustedKey(tabId, key) {
    const parts = String(key).split('+');
    const mainKey = parts.pop() || '+';
    let mods = 0;
    for (const m of parts.map((p) => p.toLowerCase())) {
      if (m === 'alt' || m === 'option') mods |= 1;
      else if (m === 'control' || m === 'ctrl') mods |= 2;
      else if (m === 'meta' || m === 'cmd' || m === 'command') mods |= 4;
      else if (m === 'shift') mods |= 8;
    }
    const def = keyDefinition(mainKey, (mods & 8) !== 0);
    // Shortcuts with Ctrl/Meta/Alt don't insert text.
    const text = mods & 7 ? '' : def.text;
    const base = {
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.keyCode,
      nativeVirtualKeyCode: def.keyCode,
      modifiers: mods,
    };
    await this.sendCommand(tabId, 'Input.dispatchKeyEvent', {
      ...base,
      type: text ? 'keyDown' : 'rawKeyDown',
      ...(text ? { text, unmodifiedText: text } : {}),
    });
    await this.sendCommand(tabId, 'Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
  }
}

const NAMED_KEYS = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { code: 'Tab', keyCode: 9 },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Delete: { code: 'Delete', keyCode: 46 },
  Escape: { code: 'Escape', keyCode: 27 },
  Esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
  ' ': { code: 'Space', keyCode: 32, text: ' ' },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  Home: { code: 'Home', keyCode: 36 },
  End: { code: 'End', keyCode: 35 },
  PageUp: { code: 'PageUp', keyCode: 33 },
  PageDown: { code: 'PageDown', keyCode: 34 },
};

export function keyDefinition(name, shift = false) {
  const named = NAMED_KEYS[name];
  if (named) return { key: named.key || name, code: named.code, keyCode: named.keyCode, text: named.text || '' };
  if (/^F([1-9]|1[0-2])$/.test(name)) return { key: name, code: name, keyCode: 111 + Number(name.slice(1)), text: '' };
  if (name.length === 1) {
    const upper = name.toUpperCase();
    if (/[A-Z]/.test(upper)) {
      const ch = shift ? upper : name;
      return { key: ch, code: `Key${upper}`, keyCode: upper.charCodeAt(0), text: ch };
    }
    if (/[0-9]/.test(name)) return { key: name, code: `Digit${name}`, keyCode: name.charCodeAt(0), text: name };
    return { key: name, code: '', keyCode: 0, text: name };
  }
  return { key: name, code: name, keyCode: 0, text: '' };
}

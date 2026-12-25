/**
 * Lightweight MAIN-world console & network ring-buffer monitor.
 * Injected lazily via chrome.scripting.executeScript({ world: 'MAIN' })
 * so the agent gets console logs & fetch/XHR traces with ZERO debugger infobar!
 */
(() => {
  if (window.__BT_MONITOR__?.installed) return;

  const MAX_LOGS = 200;
  const MAX_NET = 200;
  const consoleLogs = [];
  const networkEntries = [];

  function pushRing(arr, item, max) {
    arr.push(item);
    if (arr.length > max) arr.splice(0, arr.length - max);
  }

  function safeSerialize(arg) {
    if (arg === null) return 'null';
    if (arg === undefined) return 'undefined';
    if (typeof arg === 'string') return arg.slice(0, 600);
    if (typeof arg === 'number' || typeof arg === 'boolean') return String(arg);
    if (arg instanceof Error) return `${arg.name}: ${arg.message}`;
    try {
      const s = JSON.stringify(arg);
      return s && s.length > 600 ? s.slice(0, 600) + '…' : s;
    } catch {
      return String(arg).slice(0, 300);
    }
  }

  // Wrap console methods non-destructively
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    const orig = console[level];
    if (typeof orig !== 'function') continue;
    console[level] = function (...args) {
      pushRing(
        consoleLogs,
        {
          ts: Date.now(),
          level,
          text: args.map(safeSerialize).join(' '),
        },
        MAX_LOGS
      );
      return orig.apply(this, args);
    };
  }

  // alert/confirm/prompt stop the page until someone answers, and Chrome gives an extension no
  // way to answer one that is already open. So the page asks Brisktab's engine first, through
  // DOM events (they cross from this world to the engine's, synchronously): it answers dialogs
  // that a Brisktab action opens, so they never freeze the tab. Any other dialog is shown as
  // usual, and the engine tells Brisktab that one is open.
  for (const type of ['alert', 'confirm', 'prompt']) {
    const native = window[type];
    if (typeof native !== 'function') continue;
    window[type] = function (message, defaultValue) {
      let answer = null;
      const take = (e) => {
        try {
          answer = JSON.parse(e.detail);
        } catch {
          answer = null;
        }
      };
      document.addEventListener('__bt_dialog_answer__', take);
      try {
        const text = (v) => (v === undefined ? '' : String(v)).slice(0, 2000);
        document.dispatchEvent(
          new CustomEvent('__bt_dialog_ask__', { detail: JSON.stringify({ type, message: text(message), defaultValue: text(defaultValue) }) })
        );
      } catch {
        // a message that can't become text: show the dialog as usual
      } finally {
        document.removeEventListener('__bt_dialog_answer__', take);
      }
      if (answer?.handled) {
        if (type === 'confirm') return !!answer.accept;
        if (type === 'prompt') return answer.accept ? String(answer.promptText ?? defaultValue ?? '') : null;
        return undefined;
      }
      try {
        return native.apply(window, arguments);
      } finally {
        document.dispatchEvent(new CustomEvent('__bt_dialog_closed__'));
      }
    };
  }

  window.addEventListener('error', (ev) => {
    pushRing(
      consoleLogs,
      {
        ts: Date.now(),
        level: 'error',
        text: `Uncaught ${ev.message || 'Error'} (${ev.filename || ''}:${ev.lineno || 0})`,
      },
      MAX_LOGS
    );
  });

  window.addEventListener('unhandledrejection', (ev) => {
    pushRing(
      consoleLogs,
      {
        ts: Date.now(),
        level: 'error',
        text: `UnhandledRejection: ${safeSerialize(ev.reason)}`,
      },
      MAX_LOGS
    );
  });

  // In-flight request tracking, broadcast to the isolated-world DOM engine so it can wait for
  // "network idle" after actions. DOM events cross the MAIN/isolated world boundary; the detail
  // is a JSON string of start times (performance.now() shares one timeline across worlds).
  const inflight = new Map();
  let inflightSeq = 0;
  function broadcastInflight() {
    window.dispatchEvent(new CustomEvent('__bt_net', { detail: JSON.stringify([...inflight.values()]) }));
  }
  function trackStart() {
    const id = ++inflightSeq;
    inflight.set(id, performance.now());
    broadcastInflight();
    return id;
  }
  function trackEnd(id) {
    if (inflight.delete(id)) broadcastInflight();
  }
  window.addEventListener('__bt_net_query', broadcastInflight);

  // Wrap window.fetch. The page gets its Response as soon as headers arrive; the snippet is read
  // from a clone in the background so streaming bodies (SSE, chat UIs) are never delayed.
  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (input, init) {
      const started = performance.now();
      const method = (init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      const trackId = trackStart();
      const pending = origFetch.apply(this, arguments);
      pending.then(
        (res) => {
          trackEnd(trackId);
          const entry = {
            ts: Date.now(),
            kind: 'fetch',
            method,
            url,
            status: res.status,
            ok: res.ok,
            durationMs: Math.round(performance.now() - started),
            contentType: res.headers?.get?.('content-type') || '',
            snippet: '',
          };
          pushRing(networkEntries, entry, MAX_NET);
          const ct = entry.contentType;
          if ((ct.includes('json') || ct.includes('text')) && !ct.includes('event-stream')) {
            try {
              res
                .clone()
                .text()
                .then((txt) => (entry.snippet = txt.slice(0, 400)))
                .catch(() => {});
            } catch {
              // body already used / opaque
            }
          }
        },
        (err) => {
          trackEnd(trackId);
          pushRing(
            networkEntries,
            {
              ts: Date.now(),
              kind: 'fetch',
              method,
              url,
              status: 0,
              ok: false,
              durationMs: Math.round(performance.now() - started),
              error: err?.message || String(err),
            },
            MAX_NET
          );
        }
      );
      return pending;
    };
  }

  // Wrap XMLHttpRequest
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__btMeta = { method: String(method || 'GET').toUpperCase(), url: String(url || '') };
    return origOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    const started = performance.now();
    const meta = this.__btMeta || { method: 'GET', url: '' };
    const trackId = trackStart();
    this.addEventListener('loadend', () => {
      trackEnd(trackId);
      let snippet = '';
      try {
        if (!this.responseType || this.responseType === 'text') {
          snippet = String(this.responseText || '').slice(0, 400);
        }
      } catch {
        // ignore
      }
      pushRing(
        networkEntries,
        {
          ts: Date.now(),
          kind: 'xhr',
          method: meta.method,
          url: this.responseURL || meta.url,
          status: this.status,
          ok: this.status >= 200 && this.status < 400,
          durationMs: Math.round(performance.now() - started),
          snippet,
        },
        MAX_NET
      );
    });
    return origSend.apply(this, arguments);
  };

  window.__BT_MONITOR__ = {
    installed: true,
    getConsole({ level = 'all', pattern = '', limit = 50, clear = false } = {}) {
      let items = consoleLogs.slice();
      if (level && level !== 'all') {
        items = items.filter((x) => x.level === level);
      }
      if (pattern) {
        try {
          const rx = new RegExp(pattern, 'i');
          items = items.filter((x) => rx.test(x.text));
        } catch {
          const p = pattern.toLowerCase();
          items = items.filter((x) => x.text.toLowerCase().includes(p));
        }
      }
      const total = items.length;
      const result = items.slice(-limit);
      if (clear) consoleLogs.length = 0;
      return { total, entries: result };
    },
    getNetwork({ url_pattern = '', failed_only = false, limit = 50, clear = false } = {}) {
      let items = networkEntries.slice();
      if (failed_only) {
        items = items.filter((x) => !x.ok || x.status >= 400 || x.status === 0);
      }
      if (url_pattern) {
        try {
          const rx = new RegExp(url_pattern, 'i');
          items = items.filter((x) => rx.test(x.url));
        } catch {
          const p = url_pattern.toLowerCase();
          items = items.filter((x) => x.url.toLowerCase().includes(p));
        }
      }
      const total = items.length;
      const result = items.slice(-limit);
      if (clear) networkEntries.length = 0;
      return { total, entries: result };
    },
  };
})();

/**
 * Browser data the agent can use beyond open tabs: history, bookmarks and downloads.
 * Each needs an optional Chrome permission that the user grants the first time it is used
 * (see OPTIONAL_PERMISSION_FOR in shared/permissions.js), so a fresh install can't read them.
 * Results are compact on purpose: they go straight into the model's context.
 */

const clampInt = (v, lo, hi, dflt) => Math.max(lo, Math.min(hi, Number.isFinite(Number(v)) ? Math.round(Number(v)) : dflt));
const iso = (ms) => (ms ? new Date(ms).toISOString() : undefined);
const timeArg = (v, dflt) => {
  if (v == null || v === '') return dflt;
  if (typeof v === 'number') return v;
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw new Error(`Invalid time "${v}": use an ISO date or epoch milliseconds`);
  return t;
};

export async function historySearch({ query = '', days = 30, start_time, end_time, max_results = 25 } = {}) {
  const now = Date.now();
  const items = await chrome.history.search({
    text: String(query),
    startTime: timeArg(start_time, now - clampInt(days, 1, 3650, 30) * 86400000),
    endTime: timeArg(end_time, now),
    maxResults: clampInt(max_results, 1, 200, 25),
  });
  return {
    count: items.length,
    items: items.map((h) => ({
      title: h.title || '',
      url: h.url,
      lastVisit: iso(h.lastVisitTime),
      visits: h.visitCount,
    })),
  };
}

export async function bookmarksSearch({ query = '', max_results = 50 } = {}) {
  const limit = clampInt(max_results, 1, 500, 50);
  const nodes = query ? await chrome.bookmarks.search(String(query)) : await chrome.bookmarks.getRecent(limit);
  const found = nodes.filter((n) => n.url).slice(0, limit);

  // Folder path ("Bookmarks bar / Work") is what makes a bookmark findable for a person; resolve
  // each distinct parent once.
  const folderCache = new Map();
  const folderPath = async (id) => {
    if (!id || id === '0') return '';
    if (folderCache.has(id)) return folderCache.get(id);
    const [node] = await chrome.bookmarks.get(id).catch(() => []);
    const p = node ? [await folderPath(node.parentId), node.title].filter(Boolean).join(' / ') : '';
    folderCache.set(id, p);
    return p;
  };
  const items = [];
  for (const n of found) {
    items.push({ title: n.title, url: n.url, folder: await folderPath(n.parentId), added: iso(n.dateAdded) });
  }
  return { count: items.length, items };
}

const formatDownload = (d) => ({
  id: d.id,
  file: d.filename || '',
  url: d.finalUrl || d.url,
  mime: d.mime || '',
  bytes: d.fileSize > 0 ? d.fileSize : d.totalBytes > 0 ? d.totalBytes : d.bytesReceived,
  state: d.state,
  ...(d.error ? { error: d.error } : {}),
  ...(d.danger && d.danger !== 'safe' && d.danger !== 'accepted' ? { danger: d.danger } : {}),
  started: d.startTime,
  ...(d.endTime ? { ended: d.endTime } : {}),
  exists: d.exists,
});

function matches(d, { filename_contains, url_contains, since }) {
  if (since && Date.parse(d.startTime) < since) return false;
  if (filename_contains && !String(d.filename || '').toLowerCase().includes(String(filename_contains).toLowerCase())) return false;
  if (url_contains && !String(d.finalUrl || d.url || '').includes(url_contains)) return false;
  return true;
}

export async function downloadsList({ query, max_results = 20 } = {}) {
  const items = await chrome.downloads.search({
    ...(query ? { query: [String(query)] } : {}),
    orderBy: ['-startTime'],
    limit: clampInt(max_results, 1, 200, 20),
  });
  return { count: items.length, items: items.map(formatDownload) };
}

/**
 * Wait for a download to finish. Looks back `since_ms` (default 15 s) first, so a download that
 * the previous click already started, or even completed, is not missed.
 */
export async function downloadsWait({ filename_contains, url_contains, since_ms = 15000, timeout_ms = 30000 } = {}) {
  const filter = { filename_contains, url_contains, since: Date.now() - clampInt(since_ms, 0, 600000, 15000) };
  const timeout = clampInt(timeout_ms, 100, 120000, 30000);

  const settled = (d) => d.state === 'complete' || d.state === 'interrupted';
  const pick = async () => {
    const recent = await chrome.downloads.search({ orderBy: ['-startTime'], limit: 50 });
    const candidates = recent.filter((d) => matches(d, filter));
    return candidates.find(settled) || (candidates.length ? null : undefined);
  };

  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (fn, v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(poll);
      chrome.downloads.onChanged.removeListener(onChanged);
      chrome.downloads.onCreated.removeListener(onChanged);
      fn(v);
    };
    const check = async () => {
      const d = await pick();
      if (!d) return;
      if (d.state === 'interrupted') finish(reject, new Error(`Download "${d.filename || d.url}" failed: ${d.error || 'interrupted'}`));
      else finish(resolve, { download: formatDownload(d) });
    };
    const onChanged = () => check().catch(() => {});
    const timer = setTimeout(async () => {
      const recent = await chrome.downloads.search({ orderBy: ['-startTime'], limit: 5 }).catch(() => []);
      const inProgress = recent.filter((d) => d.state === 'in_progress' && matches(d, filter));
      // Name what did download, so a filter that was slightly off doesn't cost another turn.
      const seen = recent
        .map((d) => `${String(d.filename || d.url).split(/[\\/]/).pop()} (${d.state}, ${Math.round((Date.now() - Date.parse(d.startTime)) / 1000)} s ago)`)
        .join(', ');
      finish(
        reject,
        new Error(
          inProgress.length
            ? `Download still in progress after ${timeout} ms (${inProgress[0].bytesReceived} of ${inProgress[0].totalBytes || '?'} bytes). Call downloads wait again.`
            : `No download started within ${timeout} ms${filename_contains ? ` matching "${filename_contains}"` : ''}.` +
                (seen ? ` Most recent downloads: ${seen}.` : '')
        )
      );
    }, timeout);
    // Events alone miss downloads that started before this call: Chrome doesn't send onChanged
    // for those, so a download caught mid-way would never be seen finishing. Poll as well.
    const poll = setInterval(onChanged, 200);
    chrome.downloads.onChanged.addListener(onChanged);
    chrome.downloads.onCreated.addListener(onChanged);
    check().catch((e) => finish(reject, e));
  });
}

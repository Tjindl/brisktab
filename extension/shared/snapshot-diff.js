export function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(String(text).length / 4);
}

export function formatElementLine(el) {
  const parts = [`[${el.ref}]`, el.role || el.tag || 'node'];
  if (el.name) parts.push(JSON.stringify(el.name));
  const attrs = [];
  if (el.value !== undefined && el.value !== '') attrs.push(`val=${JSON.stringify(el.value)}`);
  if (el.placeholder) attrs.push(`ph=${JSON.stringify(el.placeholder)}`);
  if (el.checked !== undefined) attrs.push(el.checked ? 'checked' : 'unchecked');
  if (el.selected) attrs.push('selected');
  if (el.disabled) attrs.push('disabled');
  if (el.expanded !== undefined) attrs.push(el.expanded ? 'expanded' : 'collapsed');
  if (el.focused) attrs.push('focused');
  if (el.draggable) attrs.push('draggable');
  if (el.multiple) attrs.push('multiple');
  if (el.accept) attrs.push(`accept=${el.accept}`);
  if (el.href) attrs.push(`href=${el.href}`);
  if (el.inShadow) attrs.push('shadow');
  if (el.frameIndex > 0) attrs.push(`iframe:${el.frameIndex}`);
  if (attrs.length > 0) parts.push(`(${attrs.join(', ')})`);
  return parts.join(' ');
}

function fingerprint(el) {
  return JSON.stringify({
    role: el.role || '',
    tag: el.tag || '',
    name: el.name || '',
    value: el.value ?? '',
    placeholder: el.placeholder || '',
    checked: el.checked ?? null,
    selected: !!el.selected,
    disabled: !!el.disabled,
    expanded: el.expanded ?? null,
    focused: !!el.focused,
    href: el.href || '',
    draggable: !!el.draggable,
  });
}

function stableKey(el) {
  if (el.stableKey) return el.stableKey;
  return `${el.frameIndex || 0}|${el.role || el.tag}|${el.name || el.placeholder || ''}|${el.href || ''}`;
}

export function formatFullSnapshot(snapshot, { maxTokens = 3500 } = {}) {
  const header = [
    `PAGE: ${snapshot.title || '(untitled)'}`,
    `URL: ${snapshot.url || ''}`,
    `VIEWPORT: ${snapshot.viewport?.width || 0}x${snapshot.viewport?.height || 0} scroll=(${snapshot.scroll?.x || 0},${snapshot.scroll?.y || 0}/${snapshot.scroll?.maxY || 0})`,
    `ELEMENTS: ${snapshot.elements?.length || 0} (mode=${snapshot.mode || 'interactive'})`,
    '---',
  ];

  const lines = [...header];
  const charBudget = maxTokens * 4;
  let usedChars = lines.join('\n').length;
  let omitted = 0;

  for (const el of snapshot.elements || []) {
    const indent = el.depth ? '  '.repeat(Math.min(el.depth, 4)) : '';
    const line = `${indent}${formatElementLine(el)}`;
    if (usedChars + line.length + 1 > charBudget) {
      omitted++;
      continue;
    }
    lines.push(line);
    usedChars += line.length + 1;
  }

  if (omitted > 0) {
    lines.push(`... (${omitted} more elements omitted by token budget; narrow with selector or viewport_only=true)`);
  }
  if (snapshot.capped) {
    lines.push(`... (stopped at the ${snapshot.capped}-element limit; the page has more. Narrow with selector, ref or viewport_only=true, or use find_elements / extract_text)`);
  }

  const text = lines.join('\n');
  return { text, tokens: estimateTokens(text), omitted };
}

export function diffSnapshots(prev, next, { maxTokens = 3500 } = {}) {
  if (!prev || prev.url !== next.url) {
    const full = formatFullSnapshot(next, { maxTokens });
    return {
      isDiff: false,
      reason: prev ? 'url_changed' : 'no_previous_snapshot',
      text: full.text,
      tokens: full.tokens,
      fullTokens: full.tokens,
      savedTokens: 0,
      savedPercent: 0,
    };
  }

  const prevByKey = new Map();
  const prevCounts = new Map();
  for (const el of prev.elements || []) {
    const base = stableKey(el);
    const idx = prevCounts.get(base) || 0;
    prevCounts.set(base, idx + 1);
    prevByKey.set(`${base}#${idx}`, el);
  }

  const nextByKey = new Map();
  const nextCounts = new Map();
  for (const el of next.elements || []) {
    const base = stableKey(el);
    const idx = nextCounts.get(base) || 0;
    nextCounts.set(base, idx + 1);
    nextByKey.set(`${base}#${idx}`, el);
  }

  const added = [];
  const changed = [];
  const removed = [];

  for (const [k, nextEl] of nextByKey.entries()) {
    const prevEl = prevByKey.get(k);
    if (!prevEl) {
      added.push(nextEl);
    } else if (fingerprint(prevEl) !== fingerprint(nextEl)) {
      changed.push({ prev: prevEl, next: nextEl });
    }
  }

  for (const [k, prevEl] of prevByKey.entries()) {
    if (!nextByKey.has(k)) {
      removed.push(prevEl);
    }
  }

  const fullFormatted = formatFullSnapshot(next, { maxTokens: 100000 });
  const lines = [
    `DIFF: ${next.title || '(untitled)'} (${next.url})`,
    `SCROLL: (${next.scroll?.x || 0},${next.scroll?.y || 0}/${next.scroll?.maxY || 0}) | +${added.length} ~${changed.length} -${removed.length} (total ${next.elements?.length || 0})`,
  ];

  if (prev.title !== next.title) {
    lines.push(`~ TITLE: ${JSON.stringify(prev.title)} -> ${JSON.stringify(next.title)}`);
  }

  if (added.length === 0 && changed.length === 0 && removed.length === 0 && prev.title === next.title) {
    lines.push('(no semantic element changes)');
  } else {
    const budget = maxTokens * 4;
    let chars = lines.join('\n').length;
    let omitted = 0;
    const pushLine = (l) => {
      if (chars + l.length + 1 > budget) {
        omitted++;
        return;
      }
      lines.push(l);
      chars += l.length + 1;
    };
    for (const el of added) pushLine(`+ ${formatElementLine(el)}`);
    for (const { next: el } of changed) pushLine(`~ ${formatElementLine(el)}`);
    for (const el of removed) pushLine(`- ${formatElementLine(el)}`);
    if (omitted > 0) pushLine(`... (${omitted} more diff lines truncated)`);
  }

  const diffText = lines.join('\n');
  const diffTokens = estimateTokens(diffText);

  if (diffTokens >= fullFormatted.tokens * 0.85 && added.length + removed.length > 10) {
    const full = formatFullSnapshot(next, { maxTokens });
    return {
      isDiff: false,
      reason: 'major_page_change',
      text: full.text,
      tokens: full.tokens,
      fullTokens: full.tokens,
      savedTokens: 0,
      savedPercent: 0,
    };
  }

  const savedTokens = Math.max(0, fullFormatted.tokens - diffTokens);
  const savedPercent = fullFormatted.tokens > 0 ? Math.round((savedTokens / fullFormatted.tokens) * 100) : 0;

  return {
    isDiff: true,
    added: added.length,
    changed: changed.length,
    removed: removed.length,
    text: diffText,
    tokens: diffTokens,
    fullTokens: fullFormatted.tokens,
    savedTokens,
    savedPercent,
  };
}

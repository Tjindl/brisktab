/**
 * Terminal UI for setup: colours, a multi-select checklist and a wait spinner, with no
 * dependencies. Both prompts take their input and output streams so tests can drive them.
 */
import readline from 'node:readline';

export function colors(output = process.stdout) {
  const on = Boolean(output.isTTY) && !process.env.NO_COLOR && process.env.TERM !== 'dumb';
  const wrap = (open, close) => (s) => (on ? `\x1b[${open}m${s}\x1b[${close}m` : String(s));
  return {
    on,
    bold: wrap(1, 22),
    dim: wrap(2, 22),
    green: wrap(32, 39),
    yellow: wrap(33, 39),
    red: wrap(31, 39),
    cyan: wrap(36, 39),
  };
}

const ESC = '\x1b[';
const hideCursor = `${ESC}?25l`;
const showCursor = `${ESC}?25h`;

/** Pure state step for the checklist, so key handling is testable without a terminal. */
export function checklistStep(state, key) {
  const n = state.checked.length;
  const name = key?.name;
  if (key?.ctrl && name === 'c') return { ...state, done: 'abort' };
  if (name === 'escape') return { ...state, done: 'cancel' };
  if (name === 'return' || name === 'enter') return { ...state, done: 'confirm' };
  if (name === 'up' || name === 'k') return { ...state, cursor: (state.cursor - 1 + n) % n };
  if (name === 'down' || name === 'j' || name === 'tab') return { ...state, cursor: (state.cursor + 1) % n };
  if (name === 'space') {
    const checked = state.checked.slice();
    checked[state.cursor] = !checked[state.cursor];
    return { ...state, checked };
  }
  if (name === 'a') {
    const all = state.checked.every(Boolean);
    return { ...state, checked: state.checked.map(() => !all) };
  }
  return state;
}

/**
 * Ask the user to pick any of `items` ({ label, checked, note }). Resolves to an array of
 * booleans, or null if they pressed Escape. Ctrl+C restores the terminal and exits.
 */
export function checklist({ question, items, input = process.stdin, output = process.stdout }) {
  const c = colors(output);
  let state = { cursor: 0, checked: items.map((i) => Boolean(i.checked)) };
  const labelWidth = Math.max(...items.map((i) => i.label.length));
  let drawn = 0;

  const render = () => {
    const lines = [
      `  ${c.bold(question)}`,
      c.dim('  ↑ ↓ to move, space to select, a for all, enter to confirm'),
      '',
      ...items.map((item, i) => {
        const here = i === state.cursor;
        const box = state.checked[i] ? c.green('◉') : c.dim('◯');
        const label = here ? c.bold(item.label.padEnd(labelWidth)) : item.label.padEnd(labelWidth);
        return `  ${here ? c.cyan('❯') : ' '} ${box} ${label}${item.note ? '  ' + c.dim(item.note) : ''}`;
      }),
    ];
    output.write((drawn ? `${ESC}${drawn}A${ESC}J` : '') + lines.join('\n') + '\n');
    drawn = lines.length;
  };

  return new Promise((resolve) => {
    readline.emitKeypressEvents(input);
    const wasRaw = input.isRaw;
    input.setRawMode?.(true);
    input.resume();
    output.write(hideCursor);
    render();

    const finish = (result) => {
      input.off('keypress', onKey);
      input.setRawMode?.(wasRaw || false);
      input.pause();
      // Replace the list with nothing; the caller prints a one-line summary.
      output.write(`${ESC}${drawn}A${ESC}J${showCursor}`);
      resolve(result);
    };
    const onKey = (_str, key) => {
      state = checklistStep(state, key);
      if (state.done === 'abort') {
        finish(null);
        output.write('\n');
        process.exit(130);
      }
      if (state.done === 'cancel') return finish(null);
      if (state.done === 'confirm') return finish(state.checked);
      render();
    };
    input.on('keypress', onKey);
  });
}

/**
 * Show a spinner until `check()` resolves truthy, the user presses Enter, or `timeoutMs`
 * passes. Resolves to 'done', 'skipped' or 'timeout'.
 */
export function waitFor({ label, hint, check, timeoutMs = 90000, intervalMs = 500, input = process.stdin, output = process.stdout }) {
  const c = colors(output);
  const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  let frame = 0;
  let drawn = 0;
  const render = () => {
    const lines = [`  ${c.cyan(frames[frame++ % frames.length])} ${label} ${c.dim('(enter to skip)')}`];
    if (hint) lines.push(`    ${c.dim(hint)}`);
    output.write((drawn ? `${ESC}${drawn}A${ESC}J` : '') + lines.join('\n') + '\n');
    drawn = lines.length;
  };

  return new Promise((resolve) => {
    let settled = false;
    const started = Date.now();
    readline.emitKeypressEvents(input);
    const wasRaw = input.isRaw;
    input.setRawMode?.(true);
    input.resume();
    output.write(hideCursor);
    render();

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearInterval(spin);
      clearInterval(poll);
      input.off('keypress', onKey);
      input.setRawMode?.(wasRaw || false);
      input.pause();
      output.write(`${ESC}${drawn}A${ESC}J${showCursor}`);
      resolve(result);
    };
    const onKey = (_str, key) => {
      if (key?.ctrl && key.name === 'c') {
        finish('skipped');
        process.exit(130);
      }
      if (key?.name === 'return' || key?.name === 'enter' || key?.name === 'escape') finish('skipped');
    };
    input.on('keypress', onKey);
    const spin = setInterval(render, 80);
    const poll = setInterval(async () => {
      if (Date.now() - started > timeoutMs) return finish('timeout');
      try {
        if (await check()) finish('done');
      } catch {
        // keep waiting
      }
    }, intervalMs);
  });
}

/** "A", "A and B", "A, B and C" */
export function listNames(names) {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

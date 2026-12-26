// Hero replay of a real batch_actions run (open a chat, type two lines, send).
// Plays once on load; with reduced motion it shows the finished state instead.
(() => {
  const demo = document.getElementById('demo');
  if (!demo) return;
  const $ = (s) => demo.querySelector(s);
  const chat = $('[data-step="open"]');
  const title = $('[data-title]');
  const bubbles = $('[data-bubbles]');
  const composer = $('[data-composer]');
  const now = $('[data-now]');
  const log = $('[data-log]');
  const calls = [...demo.querySelectorAll('[data-act]')];
  const message = 'Hi!\nSee you at 5';
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let timers = [];

  const at = (ms, fn) => timers.push(setTimeout(fn, ms));
  const placeholder = () => (composer.innerHTML = '<span class="ph">Type a message</span>');

  // Light up the part of the call that is running now ('' for none).
  const running = (act) => calls.forEach((el) => el.classList.toggle('on', el.dataset.act === act));
  function bubble(text, incoming) {
    const b = document.createElement('div');
    b.className = incoming ? 'bubble in' : 'bubble';
    b.textContent = text;
    bubbles.append(b);
  }
  function logLines(lines) {
    log.replaceChildren(
      ...lines.map(([text, time]) => {
        const li = document.createElement('li');
        li.append(Object.assign(document.createElement('span'), { textContent: text }), time || '');
        return li;
      })
    );
  }
  function openChat() {
    chat.className = 'open';
    title.textContent = 'Grace Hopper';
    bubbles.textContent = '';
    bubble('Did the build pass?', true);
  }

  function reset() {
    timers.forEach(clearTimeout);
    timers = [];
    demo.classList.remove('acting');
    chat.className = '';
    title.textContent = 'Pick a chat';
    bubbles.textContent = '';
    composer.classList.remove('hit');
    placeholder();
    now.textContent = 'Waiting for your agent';
    running('');
    logLines([['Nothing yet']]);
  }

  function finished() {
    demo.classList.remove('acting');
    running('');
    openChat();
    composer.classList.remove('hit');
    placeholder();
    bubble(message);
    logLines([['Ran 2 steps', '200 ms'], ['Clicked “Grace Hopper”'], ['Typed “Hi! See you at 5”']]);
    now.textContent = 'Ran 2 steps';
  }

  function play() {
    reset();
    if (reduce) return finished();
    at(500, () => {
      demo.classList.add('acting');
      running('open');
      chat.className = 'hit';
      now.textContent = 'Clicking “Grace Hopper”';
    });
    at(1100, () => {
      running('type');
      openChat();
      composer.classList.add('hit');
      composer.textContent = '';
      now.textContent = 'Typing into “Type a message”';
    });
    [...message].forEach((ch, i) => at(1300 + i * 70, () => (composer.textContent += ch)));
    const sent = 1300 + message.length * 70 + 350;
    at(sent, () => {
      now.textContent = 'Pressing Enter';
    });
    at(sent + 300, finished);
  }

  $('[data-replay]').addEventListener('click', play);
  // Start when the demo is on screen, so people below the fold still see it run.
  new IntersectionObserver((entries, obs) => {
    if (entries.some((e) => e.isIntersecting)) {
      obs.disconnect();
      play();
    }
  }, { threshold: 0.4 }).observe($('.window'));
})();

// The race: replay the measured times on a real clock when asked.
(() => {
  const race = document.querySelector('[data-race]');
  if (!race) return;
  const button = race.querySelector('[data-race-start]');
  const lanes = [...race.querySelectorAll('.lane')].map((el) => ({
    el,
    ms: Number(el.dataset.ms),
    bar: el.querySelector('.lane-bar'),
    time: el.querySelector('.lane-time'),
  }));
  const longest = Math.max(...lanes.map((l) => l.ms));
  button.hidden = false;
  button.addEventListener('click', () => {
    button.disabled = true;
    const start = performance.now();
    const frame = (t) => {
      const elapsed = Math.max(0, t - start);
      for (const l of lanes) {
        const ms = Math.min(elapsed, l.ms);
        l.bar.style.width = `${(ms / longest) * 100}%`;
        l.time.textContent = `${(ms / 1000).toFixed(2)} s`;
        l.el.classList.toggle('waiting', elapsed < l.ms);
      }
      if (elapsed < longest) return requestAnimationFrame(frame);
      button.disabled = false;
      button.textContent = 'Run it again';
    };
    requestAnimationFrame(frame);
  });
})();

// Copy buttons beside commands.
document.querySelectorAll('[data-copy]').forEach((button) => {
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(button.dataset.copy);
      button.textContent = 'Copied';
    } catch {
      button.textContent = 'Press ⌘/Ctrl+C';
      getSelection().selectAllChildren(button.parentElement.querySelector('code'));
    }
    setTimeout(() => (button.textContent = 'Copy'), 2000);
  });
});

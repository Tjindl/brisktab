// The landing page's agent. Each [data-scene] plays once when the reader reaches it; nothing
// scrolls the page for them. Stop really pauses it, and the checkout's ask waits for an answer.
// With reduced motion, or without scripts, the page shows the finished states from the HTML.
(() => {
  const $ = (s, el = document) => el.querySelector(s);
  const page = $('.page');
  const panel = $('.panel');
  const cursor = $('[data-cursor]');
  if (!panel || !cursor) return;
  const now = $('[data-now]');
  const log = $('[data-log]');
  const stop = $('[data-stop]');
  const ask = $('[data-ask]');
  const replay = $('[data-replay]');
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;

  // ---------------------------------------------------------------- the race, on a real clock
  const race = $('[data-race]');
  const raceButton = $('[data-race-start]');
  const lanes = [...document.querySelectorAll('.lane')].map((el) => ({ el, ms: Number(el.dataset.ms), bar: $('.lane-bar', el), time: $('.lane-time', el) }));
  const longest = Math.max(...lanes.map((l) => l.ms));
  let raceDone = Promise.resolve();
  function runRace() {
    raceButton.disabled = true;
    raceDone = new Promise((done) => {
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
        raceButton.disabled = false;
        raceButton.textContent = 'Run it again';
        done();
      };
      requestAnimationFrame(frame);
    });
  }
  if (race) {
    raceButton.hidden = false;
    raceButton.addEventListener('click', runRace);
  }
  if (still) return;

  // ---------------------------------------------------------------- the panel
  let stopped = false;
  let lastNow = '';
  const say = (text) => {
    lastNow = text;
    if (!stopped) now.textContent = text;
  };
  function note(text, time = '') {
    const li = document.createElement('li');
    for (const t of [text, time]) li.append(Object.assign(document.createElement('span'), { textContent: t }));
    log.prepend(li);
    while (log.children.length > 7) log.lastChild.remove();
  }
  function setStopped(on) {
    stopped = on;
    panel.classList.toggle('stopped', on);
    cursor.classList.toggle('off', on);
    stop.firstElementChild.textContent = on ? 'Resume agent' : 'Stop agent';
    $('[data-status]').textContent = on ? 'Stopped by you' : 'Connected to your agent';
    now.textContent = on ? 'Stopped. Nothing runs until you resume.' : lastNow;
    note(on ? 'You stopped the agent' : 'You resumed the agent');
  }
  stop.hidden = false;
  stop.addEventListener('click', () => setStopped(!stopped));
  addEventListener('keydown', (e) => {
    if (e.altKey && e.shiftKey && e.code === 'KeyP') {
      e.preventDefault();
      setStopped(!stopped);
    }
  });

  // ---------------------------------------------------------------- moving and waiting
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  /** Wait ms of un-stopped time. */
  async function wait(ms) {
    for (let left = ms; left > 0 || stopped; left -= stopped ? 0 : 40) await sleep(40);
  }
  /** Move to a point inside an element, in page coordinates so the cursor scrolls with it. */
  async function moveTo(el, x = 0.5, y = 0.6) {
    await wait(1);
    const box = page.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    const left = r.left - box.left + r.width * x;
    const top = r.top - box.top + page.scrollTop + r.height * y;
    cursor.style.translate = `${Math.min(left, page.clientWidth - 125)}px ${top}px`;
    await wait(850);
  }
  async function press(el) {
    await wait(1);
    el.classList.add('hit');
    cursor.classList.add('press');
    await wait(260);
    cursor.classList.remove('press');
    await wait(200);
    el.classList.remove('hit');
  }

  // ---------------------------------------------------------------- scenes
  const chat = $('[data-chat]');
  const title = $('[data-title]');
  const bubbles = $('[data-bubbles]');
  const composer = $('[data-composer]');
  const pay = $('[data-pay]');
  const bubble = (text, cls = '') => bubbles.append(Object.assign(document.createElement('div'), { className: `bubble ${cls}`, textContent: text }));
  const emptyComposer = () => composer.replaceChildren(Object.assign(document.createElement('span'), { className: 'ph', textContent: 'Type a message' }));
  function resetChat() {
    chat.classList.remove('open');
    title.textContent = 'Pick a chat';
    bubbles.replaceChildren();
    emptyComposer();
  }

  /** The reader's answer to the ask: 'allow', 'deny', or 'none' after a while. */
  let cancelAsk = () => {};
  function askReader() {
    ask.hidden = false;
    return new Promise((resolve) => {
      const finish = (answer) => {
        clearTimeout(timer);
        ask.hidden = true;
        ask.onclick = null;
        cancelAsk = () => {};
        resolve(answer);
      };
      const timer = setTimeout(() => finish('none'), 25000); // as long as the real one waits
      ask.onclick = (e) => {
        const button = e.target.closest('[data-answer]');
        if (button) finish(button.dataset.answer);
      };
      cancelAsk = () => finish('changed');
    });
  }

  const scenes = {
    async chat() {
      resetChat();
      say('Clicking “Grace Hopper”');
      await wait(500);
      await moveTo(chat, 0.5, 0.55);
      await press(chat);
      chat.classList.add('open');
      title.textContent = 'Grace Hopper';
      bubble('Did the build pass?', 'in');
      note('Clicked “Grace Hopper”');
      say('Typing into “Type a message”');
      await moveTo(composer, 0.45, 0.6);
      composer.classList.add('hit');
      composer.textContent = '';
      for (const ch of 'Hi!\nSee you at 5') {
        composer.textContent += ch;
        await wait(60);
      }
      note('Typed “Hi! See you at 5”');
      say('Pressing Enter');
      await wait(450);
      composer.classList.remove('hit');
      emptyComposer();
      bubble('Hi!\nSee you at 5');
      note('Pressed Enter');
      say('Message sent');
    },
    async race() {
      say(`Clicking “${raceButton.textContent}”`);
      await moveTo(raceButton, 0.5, 0.65);
      await press(raceButton);
      note(`Clicked “${raceButton.textContent}”`);
      if (!raceButton.disabled) raceButton.click();
      say('Waiting for the page to settle');
      await raceDone;
      note('The page settled');
      say('Race finished');
      await moveTo($('.race .fine'), 0.9, 0.5); // off the results
    },
    async tools() {
      say('Finding the tools on this page');
      const groups = [...document.querySelectorAll('.tools-used')].slice(0, 3);
      for (const g of groups) {
        await moveTo(g, 0.3, 0.7);
        await press(g);
      }
      const count = document.querySelectorAll('.tools-used a').length;
      note(`Found ${count} links`);
      say(`Found ${count} tools, each linked to its docs`);
    },
    async pay() {
      pay.className = 'pay';
      pay.textContent = 'Pay now';
      const mode = $('.modes input:checked').value;
      say('Going to “Pay now”');
      await moveTo(pay, 0.55, 0.6);
      if (mode !== 'autopilot') {
        say('Waiting for your OK');
        const answer = await askReader();
        if (answer === 'changed') return;
        if (answer !== 'allow') {
          note(answer === 'deny' ? 'You denied “Pay now”' : 'No answer, so it didn’t click');
          say(answer === 'deny' ? 'You said no, so it didn’t click' : 'No answer, so it didn’t click');
          return;
        }
        note('You allowed “Pay now” once');
      }
      await press(pay);
      pay.className = 'pay done';
      pay.textContent = 'Paid (not really)';
      note('Clicked “Pay now”');
      say(mode === 'autopilot' ? 'Clicked it without asking' : 'Clicked it, with your OK');
    },
    async setup() {
      say('Finding the setup command');
      await moveTo($('[data-command]'), 0.4, 0.75);
      note('Found “npx brisktab setup”');
      say('This step is yours: run it in your terminal');
    },
  };

  // ---------------------------------------------------------------- play what's on screen
  const areas = [...document.querySelectorAll('[data-scene]')];
  const played = new Set();
  let playing = null;
  /** The scene nearest the middle of the screen, if one is really in view. */
  function inView() {
    const middle = innerHeight / 2;
    return areas
      .map((el) => ({ el, r: el.getBoundingClientRect() }))
      .filter(({ r }) => r.top < innerHeight * 0.72 && r.bottom > innerHeight * 0.3)
      .sort((a, b) => Math.abs((a.r.top + a.r.bottom) / 2 - middle) - Math.abs((b.r.top + b.r.bottom) / 2 - middle))[0]?.el;
  }
  async function play(el) {
    playing = el;
    replay.hidden = true;
    played.add(el);
    await scenes[el.dataset.scene]();
    playing = null;
    replay.hidden = false;
    next();
  }
  function next() {
    const el = !playing && inView();
    if (el && !played.has(el)) play(el);
  }
  let queued = 0;
  addEventListener('scroll', () => {
    clearTimeout(queued);
    queued = setTimeout(next, 180); // once the reader has settled somewhere
  }, { passive: true, capture: true });
  replay.addEventListener('click', () => {
    const el = inView();
    if (el && !playing) play(el);
  });
  document.querySelector('.modes').addEventListener('change', () => {
    const el = $('[data-scene="pay"]');
    played.delete(el);
    if (playing === el) cancelAsk();
    else next();
  });

  resetChat();
  log.replaceChildren();
  say('Reading the page');
  // Start beside the last button with room next to it, clear of the text.
  const box = page.getBoundingClientRect();
  const spots = [...document.querySelectorAll('.cta .btn')].map((b) => b.getBoundingClientRect());
  const spot = spots.findLast((r) => r.right - box.left + 40 < page.clientWidth - 125) || spots[0];
  cursor.style.translate = `${Math.min(spot.right - box.left + 40, page.clientWidth - 125)}px ${spot.top - box.top + page.scrollTop + 8}px`;
  cursor.hidden = false;
  setTimeout(() => {
    note('Read the page');
    say('Scroll down, and it will get to work');
    next();
  }, 1100);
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

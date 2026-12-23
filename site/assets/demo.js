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
  const message = 'Hi!\nSee you at 5';
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let timers = [];

  const at = (ms, fn) => timers.push(setTimeout(fn, ms));
  const placeholder = () => (composer.innerHTML = '<span class="ph">Type a message</span>');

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
  }

  function finished() {
    demo.classList.remove('acting');
    chat.className = 'open';
    title.textContent = 'Grace Hopper';
    composer.classList.remove('hit');
    placeholder();
    bubbles.innerHTML = '';
    const b = document.createElement('div');
    b.className = 'bubble';
    b.textContent = message;
    bubbles.append(b);
    now.textContent = 'Ran 2 steps';
  }

  function play() {
    reset();
    if (reduce) return finished();
    at(500, () => {
      demo.classList.add('acting');
      chat.className = 'hit';
      now.textContent = 'Clicking “Grace Hopper”';
    });
    at(1100, () => {
      chat.className = 'open';
      title.textContent = 'Grace Hopper';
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
  }, { threshold: 0.4 }).observe(demo);
})();

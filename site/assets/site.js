// Every page: the light/dark switch, and the docs' "you are here" marker.
// Loaded in <head> without defer, so a saved theme applies before the first paint.
(() => {
  const root = document.documentElement;
  const system = matchMedia('(prefers-color-scheme: dark)');
  const ICONS = {
    light: '<circle cx="12" cy="12" r="4.2"/><path d="M12 2.5v2.2M12 19.3v2.2M2.5 12h2.2M19.3 12h2.2M5.3 5.3l1.5 1.5M17.2 17.2l1.5 1.5M18.7 5.3l-1.5 1.5M6.8 17.2l-1.5 1.5"/>',
    dark: '<path d="M20 14.2A8.3 8.3 0 0 1 9.8 4a8.3 8.3 0 1 0 10.2 10.2Z"/>',
  };
  const current = () => root.dataset.theme || (system.matches ? 'dark' : 'light');
  const other = () => (current() === 'dark' ? 'light' : 'dark');

  // Storage can be blocked; the switch then lasts until the page closes.
  try {
    const saved = localStorage.getItem('theme');
    if (saved === 'light' || saved === 'dark') root.dataset.theme = saved;
  } catch {}

  document.addEventListener('DOMContentLoaded', () => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'theme';
    const draw = () => {
      button.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[other()]}</svg>`;
      button.title = `Switch to ${other()} mode`;
      button.setAttribute('aria-label', button.title);
    };
    const apply = (next) => {
      // Choosing what the system already uses goes back to following the system.
      const followsSystem = next === (system.matches ? 'dark' : 'light');
      if (followsSystem) delete root.dataset.theme;
      else root.dataset.theme = next;
      try {
        if (followsSystem) localStorage.removeItem('theme');
        else localStorage.setItem('theme', next);
      } catch {}
      draw();
    };
    button.addEventListener('click', async () => {
      const next = other();
      if (!document.startViewTransition || matchMedia('(prefers-reduced-motion: reduce)').matches) return apply(next);
      // The new theme grows out of the button until it covers the farthest corner.
      const r = button.getBoundingClientRect();
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
      root.dataset.switching = '';
      const change = document.startViewTransition(() => apply(next));
      try {
        await change.ready;
        root.animate(
          { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] },
          { duration: 650, easing: 'cubic-bezier(0.45, 0, 0.2, 1)', pseudoElement: '::view-transition-new(root)' }
        );
        await change.finished;
      } catch {
        // Skipped, for example by a second click or a hidden tab: the theme has still changed.
      }
      delete root.dataset.switching;
    });
    system.addEventListener('change', draw);
    draw();
    document.querySelector('.toolbar')?.append(button);

    // The page scrolls inside the window, so give it the keyboard: space, arrows and Page Down.
    if (!location.hash) document.querySelector('.page')?.focus({ preventScroll: true });

    // Docs: mark the section being read in the table of contents.
    const links = [...document.querySelectorAll('.toc a')];
    const targets = links.map((a) => document.getElementById(a.hash.slice(1)));
    if (!links.length) return;
    let queued = false;
    const mark = () => {
      queued = false;
      let at = -1;
      targets.forEach((t, i) => {
        if (t && t.getBoundingClientRect().top < 220) at = i;
      });
      links.forEach((a, i) => (i === at ? a.setAttribute('aria-current', 'true') : a.removeAttribute('aria-current')));
    };
    addEventListener('scroll', () => {
      if (!queued) requestAnimationFrame(mark);
      queued = true;
    }, { passive: true, capture: true }); // capture: the page scrolls, not the document
    mark();
  });
})();

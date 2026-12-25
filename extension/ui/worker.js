/**
 * Ask the service worker something from the popup or side panel. While the worker starts or
 * restarts, the ask can fail ("Receiving end does not exist"), so it's tried a few times.
 */
export async function askWorker(msg, { tries = 4 } = {}) {
  let last;
  for (let i = 0; i < tries; i++) {
    if (i) await new Promise((r) => setTimeout(r, 150 * 2 ** (i - 1)));
    try {
      const res = await chrome.runtime.sendMessage(msg);
      if (res) return res;
      last = new Error('no answer');
    } catch (err) {
      last = err;
    }
  }
  throw last;
}

export const NOT_RESPONDING =
  "Brisktab isn't responding. Close this and open it again. If that doesn't help, turn Brisktab off and on at chrome://extensions.";

/** Show that the worker didn't answer, in the status line the page already has. */
export function showNotResponding(detail = '') {
  const status = document.getElementById('status');
  const text = document.getElementById('statusText');
  if (status) status.dataset.state = 'offline';
  if (text) text.textContent = NOT_RESPONDING;
  if (detail) console.warn('[brisktab] the service worker did not answer:', detail);
}

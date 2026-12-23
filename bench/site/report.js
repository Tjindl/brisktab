// Tells the benchmark grader what happened on this page. Events are always kept in window.__ev;
// pages that set window.REPORT_LOCAL = true are graded over a separate DevTools connection instead
// of a network request, so grading never adds traffic the tool under test would wait for.
window.__ev = [];
window.report = (task, type, data = {}) => {
  window.__ev.push({ task, type, data });
  if (!window.REPORT_LOCAL) return fetch('/__event', { method: 'POST', body: JSON.stringify({ task, type, data }) });
};

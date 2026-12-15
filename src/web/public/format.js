// Pure board helpers (no DOM) so node:test can import them.

/** Two largest units, no zero padding; below an hour always minutes + seconds. */
export function fmtCountdown(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d) return [d + 'd', h + 'h'];
  if (h) return [h + 'h', m + 'm'];
  return [m + 'm', (s % 60) + 's'];
}

/** Elapsed ms -> largest single unit, floored: 45s, 6m, 1h, 3d. */
export function fmtAgo(ms) {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (s >= 86400) return Math.floor(s / 86400) + 'd';
  if (s >= 3600) return Math.floor(s / 3600) + 'h';
  if (s >= 60) return Math.floor(s / 60) + 'm';
  return s + 's';
}

const byLastUser = (a, b) => {
  const x = a.lastUserMessageAt;
  const y = b.lastUserMessageAt;
  if (x == null && y == null) return 0;
  if (x == null) return 1;
  if (y == null) return -1;
  return y - x;
};

export function groupSessions(sessions) {
  const g = { running: [], idle: [], pending: [], stopped: [] };
  for (const s of sessions) (g[s.state] || g.stopped).push(s);
  for (const k of Object.keys(g)) g[k].sort(byLastUser);
  return g;
}

/** Thread order used by the popovers: Main first, then the left list order. */
export function orderThreads(sessions) {
  const g = groupSessions(sessions);
  return ['main', ...['running', 'idle', 'pending', 'stopped'].flatMap((k) => g[k].map((s) => s.id))];
}

/** Removes leading status icons / pictographs (and the spaces after them) from a thread name. */
export function stripIcons(name) {
  return String(name).replace(/^[\p{Extended_Pictographic}️‍\s]+/u, '');
}

/** `sonnet · 42%`; the percentage is left out while the session has not reported one. */
export function modelLine(model, percent) {
  return typeof percent === 'number' && Number.isFinite(percent)
    ? model + ' · ' + Math.round(percent) + '%'
    : String(model);
}

/** The first session in `sessions` whose id is not in `before` (a just-created thread), else undefined. */
export function newSessionId(before, sessions) {
  return sessions.find((s) => !before.has(s.id))?.id;
}

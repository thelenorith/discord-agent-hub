// Browser board. No build step, no libraries; every piece of server data goes in through textContent.
import {
  fmtCountdown,
  fmtAgo,
  foldApproved,
  canDismiss,
  hideQueuedReady,
  chipUrls,
  modelLine,
  prsByThread,
  ofThread,
  quotaBar,
  splitAnswer,
  stripIcons,
  recExt,
  fmtMb,
} from './format.js';
import { fileChip, fileUrl, isImage } from './files.js';
import { dropAt, moveEdge, orderSessions, showMain, visibleSessions } from './order.js';
import {
  addGroup,
  counts,
  deleteGroup,
  expandedIds,
  groupOf,
  layout,
  moveGroup,
  moveThread,
  renameGroup,
} from './groups.js';
import { parseBlocks } from './markdown.js';
import { UNREAD_ROLES, anyUnread, unreadFrom } from './unread.js';
import { deadline } from './qtimer.js';
import { setTabDot } from './tabdot.js';
import { putPart, dropPart, putLiveChunk, dropLive, listRecordings, dropRecording } from './recstore.js';
import { RETRY_MS, makeCutter, retryable, rowState, voiceChipLabel, voiceDownload, voiceUrl } from './voice.js';
import { hostRows, hostUpdate, openTarget } from './host.js';
import { DEFAULT_COLORS, IMAGE_SCALES, MODELS, WIDTHS, modelColor, parseSettings } from './settings.js';
import { parseLast } from './imageview.js';
import { openViewer } from './viewer.js';

const $ = (id) => document.getElementById(id);
function h(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
const on = (e, ev, fn) => (e.addEventListener(ev, fn), e);

const MAX_HUB_UPLOAD = 19 * 1024 * 1024; // the hub takes 20 MiB; 1 MiB margin. Above this: gzip if it then fits, else the drop
const MIMES = ['audio/webm;codecs=opus', 'audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/ogg;codecs=opus'];
const PR_GROUPS = [
  ['dismissed', 'Manual', 'dism'],
  ['editing', 'Editing', 'edit'],
  ['pending', 'Pending', 'pend'],
  ['reviewing', 'Reviewing', 'blue'],
  ['ready', 'Ready', 'green'],
];

const DOT_HELP = {
  running: 'Green: working on a turn now',
  pending: 'Yellow: waiting for a free slot to start',
  idle: 'Blue: session is alive and waiting for your message',
  stopped: 'Grey: no process; it starts when you send a message',
};
let dragId = ''; // thread or group being dragged in the list
let dragKind = ''; // 'thread' | 'group' | ''
let state = null;
let pendingOpen = null; // a host's request to open a thread that arrived before the first state
let skew = 0; // server clock minus local clock, so countdowns follow the hub's clock
let sel = 'main';
let pop = '';
let hist = false;
let rowPop = null; // { kind, id }: popup of ONE thread's items of one kind, opened from a chip in the thread list (see renderRowPop)
let es = null;
const chats = new Map(); // threadId -> ChatMessage[]
const loading = new Map(); // threadId -> events that arrived during the history fetch
const typing = new Set();
const files = new Map(); // threadId -> composer chips
const drafts = new Map(); // threadId -> composer text
let rec = null;
let localN = 0;
const msgEls = new Map(); // message id -> element (selected thread only)
// Read state lives on the hub (per owner). A thread is read while it is open in a visible tab, unless the owner chose "Mark unread".
let prefs = { settings: null, read: {} };
let openedFor = null; // thread whose "New" line was placed since it was opened
let divider = ''; // id of the first unread message of the open thread: the "New" line goes above it
let divEl = null;
let hold = ''; // thread kept unread by "Mark unread from here" until the owner leaves it

const now = () => Date.now() + skew;

// ---------- settings (profile menu; the hub keeps them, localStorage is only a cache) ----------
const SETTINGS_KEY = 'board.settings';
let cfg = parseSettings(localGet());
function localGet() {
  try {
    return localStorage.getItem(SETTINGS_KEY);
  } catch {
    return null; // storage blocked: defaults, not saved
  }
}
function saveCfg() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(cfg));
  } catch {
    /* storage blocked */
  }
  applyCfg();
  clearTimeout(saveTimer); // colour pickers fire continuously: one save when they pause
  saveTimer = setTimeout(() => {
    saveTimer = null;
    post('/api/prefs', cfg);
  }, 400);
}
let saveTimer = null;
function onPrefs(p) {
  prefs = p;
  if (p.settings && !saveTimer) {
    cfg = parseSettings(JSON.stringify(p.settings));
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(cfg));
    } catch {
      /* storage blocked */
    }
    applyCfg();
  } else if (!p.settings && localGet() !== null) post('/api/prefs', cfg); // first run with the hub: keep what this browser had
  if (state) renderSide();
}
function applyCfg() {
  document.documentElement.style.setProperty('--cw', WIDTHS[cfg.width] + '%');
  if (state) {
    renderSide();
    renderTitle();
  }
}
const paintModel = (el, model) => {
  const c = modelColor(cfg, model);
  if (c) el.style.color = c;
  return el;
};

// ---------- http ----------
async function api(path, o = {}) {
  const init = { method: o.method || 'GET', headers: {} };
  if (o.json !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(o.json);
  } else if (o.raw !== undefined) {
    init.headers['Content-Type'] = o.type || 'application/octet-stream';
    init.body = o.raw;
  }
  try {
    const r = await fetch(path, init);
    if (r.status === 401 && !o.noAuth) showSignin();
    let data = null;
    try {
      data = await r.json();
    } catch {
      /* empty or non-JSON body */
    }
    return { ok: r.ok, status: r.status, data };
  } catch (e) {
    return { ok: false, status: 0, data: { error: String(e && e.message ? e.message : e) } };
  }
}
const errText = (r) => (r.data && r.data.error) || 'request failed (' + r.status + ')';
const post = (path, json) => api(path, { method: 'POST', json: json === undefined ? {} : json });

// ---------- state ----------
async function loadState() {
  const r = await api('/api/state');
  if (r.ok && r.data) setState(r.data);
}
function setState(s) {
  state = s;
  skew = s.now - Date.now();
  if (openNew && s.sessions.some((x) => x.id === openNew)) openNewThread();
  if (sel !== 'main' && !s.sessions.some((x) => x.id === sel)) select('main', true);
  renderTop();
  renderSide();
  renderTitle();
  if (pendingOpen) {
    const m = pendingOpen;
    pendingOpen = null;
    openFromHost(m);
  }
}
async function act(path, json) {
  const r = await post(path, json);
  if (!r.ok) localMsg(sel, 'Action failed: ' + errText(r));
  await loadState();
}
const session = (id) => (state ? state.sessions.find((x) => x.id === id) : undefined);
function threadName(id) {
  if (id === 'main') return 'Hub (main)';
  const s = session(id);
  return s ? (s.asking ? '⏳ ' : '') + stripIcons(s.name) : id;
}

// ---------- top bar ----------
// CPU and memory of the hub host, top left above the thread list: two numbers (refreshed every 30 s). Each opens a popover like the PR chips do, with the five
// biggest consumers, rolled up per thread (a snapshot read from the host when it opens, refreshed while it stays open; not a history).
const hostEl = h('div', 'host');
let hostStat = null; // { cpu, mem } in percent
let hostProcs = null; // the last /api/host/procs answer
let hostProcsAt = 0; // when the last read was STARTED (success or not): a failing host must not be asked again on every render
let hostProcsBusy = false;
let hostProcsFailed = false;
async function pollHost() {
  const r = await api('/api/host');
  if (r.ok && r.data) {
    hostStat = r.data;
    renderHost();
    if (r.data.cpu === null) setTimeout(pollHost, 6000); // no CPU reading yet (the hub has just started): ask again soon, not in 30 s
  }
}
async function loadProcs() {
  if (hostProcsBusy) return;
  hostProcsBusy = true;
  hostProcsAt = Date.now();
  const r = await api('/api/host/procs');
  hostProcsBusy = false;
  hostProcsFailed = !(r.ok && r.data);
  if (!hostProcsFailed) hostProcs = r.data;
  renderHost();
}
function hostRow(c, value) {
  const row = h('div', 'hr');
  const name = c.kind === 'thread' ? threadName(c.threadId) : c.label;
  const n = h('span', 'hn', name);
  if (c.kind === 'thread' && session(c.threadId)) {
    n.classList.add('pthr');
    on(n, 'click', () => {
      pop = '';
      select(c.threadId);
    });
  }
  row.append(n, h('span', 'hv', value));
  return row;
}
function hostPop(key) {
  const p = h('div', 'pop hostpop');
  on(p, 'click', (e) => e.stopPropagation());
  const rows = hostProcs ? (key === 'cpu' ? hostProcs.cpu : hostProcs.mem) : null;
  if (!rows) p.append(h('div', 'empty', hostProcsFailed ? 'Could not read the host processes' : 'Reading the host…'));
  else if (!rows.length) p.append(h('div', 'empty', 'Nothing is using the CPU right now'));
  else
    for (const c of rows)
      p.append(
        hostRow(
          c,
          key === 'cpu' ? c.cpu + '%' : c.memMb >= 1024 ? (c.memMb / 1024).toFixed(1) + ' GB' : c.memMb + ' MB',
        ),
      );
  if (hostProcs)
    p.append(h('div', 'm', 'as of ' + new Date(hostProcs.t).toLocaleTimeString('en-US', { hour12: false })));
  return p;
}
function renderHost() {
  hostEl.replaceChildren();
  if (!hostStat) return;
  for (const [key, label, val] of [
    ['cpu', 'CPU', hostStat.cpu],
    ['mem', 'MEM', hostStat.mem],
  ]) {
    const c = h('div', 'hc' + (pop === key ? ' open' : ''));
    c.append(h('small', '', label), h('b', '', val === null ? '…' : val + '%'));
    on(c, 'click', (e) => {
      e.stopPropagation();
      togglePop(key);
    });
    on(c, 'mouseenter', () => hoverIn(key));
    hostEl.append(c);
  }
  if (pop === 'cpu' || pop === 'mem') {
    hostEl.append(hostPop(pop));
    if (Date.now() - hostProcsAt > 15000) loadProcs(); // a snapshot older than that is read again while the popover is open
  }
}
on(hostEl, 'mouseenter', () => clearTimeout(hoverTimer)); // the popover is inside: crossing the gap to it must cancel the pending close
on(hostEl, 'mouseleave', hoverOut);
setInterval(pollHost, 30000);
pollHost();
setInterval(() => {
  if (pop === 'cpu' || pop === 'mem') loadProcs();
}, 30000);

// Approved is not a group of its own: an approved PR stays in Ready with an "approved" label (see foldApproved).
function prCards() {
  return hideQueuedReady(foldApproved(state.prs));
}
// Refresh pull requests: re-polls the hub's PR feed now. The state lives here, not on the button, because every state push rebuilds the top bar.
let prRefreshing = false;
let prRefreshNote = ''; // why the last click failed; shown in the tooltip until the next one
const REFRESH_SVG =
  '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" /><path d="M21 3v5h-5" /></svg>';
// The feed is unhealthy when a poll failed (prsError) or the last good data is older than three poll intervals (the hub polls every minute).
// Returns the plain-words explanation (what, since when, how old the chips are, when it retries, what a click does), or null while fine.
function prProblem() {
  if (!state) return null;
  const at = (ms) => new Date(ms).toLocaleTimeString('en-GB');
  const old = state.prsUpdatedAt && Date.now() - state.prsUpdatedAt > 180000;
  if (!state.prsError && !(state.prsFailures > 0) && !old) return null;
  const e = state.prsError || '';
  const http = /HTTP (\d{3})/.exec(e);
  const what = /rate limit/i.test(e)
    ? 'GitHub rate limit reached'
    : http
      ? 'GitHub returned ' + http[1]
      : /unreadable|no data/i.test(e)
        ? 'GitHub sent an incomplete answer'
        : /timed out/i.test(e)
          ? 'GitHub did not answer in time'
          : e || 'no update from GitHub';
  const n = state.prsFailures || 0;
  const lines = [what + (e && !http && what !== e ? ' (' + e + ')' : '') + '.'];
  if (state.prsFailingSince)
    lines.push('Failing since ' + at(state.prsFailingSince) + ', ' + n + ' failed poll' + (n === 1 ? '' : 's') + '.');
  lines.push(
    state.prsUpdatedAt ? 'The chips show data from ' + at(state.prsUpdatedAt) + '.' : 'The chips have no data yet.',
  );
  if (state.prsNextTryAt)
    lines.push(
      'The hub keeps retrying: next try in ' +
        Math.max(0, Math.round((state.prsNextTryAt - Date.now()) / 1000)) +
        ' s.',
    );
  lines.push('Click to refresh now.');
  return lines;
}
function prRefreshTitle() {
  const parts = ['Refresh pull requests'];
  const bad = prProblem();
  if (bad) parts.push(...bad);
  else if (state && state.prsUpdatedAt)
    parts.push('Updated ' + new Date(state.prsUpdatedAt).toLocaleTimeString('en-GB'));
  if (prRefreshNote) parts.push('⚠ ' + prRefreshNote);
  return parts.join('\n');
}
async function refreshPrs() {
  if (prRefreshing) return;
  prRefreshing = true;
  prRefreshNote = '';
  renderTop();
  const r = await post('/api/prs/refresh');
  prRefreshing = false;
  if (!r.ok) prRefreshNote = errText(r);
  else if (r.data && r.data.error) prRefreshNote = r.data.error;
  renderTop();
}
function prRefreshBtn() {
  const b = h('button', 'ib rfb' + (prRefreshing ? ' spin' : '') + (prProblem() ? ' bad' : ''));
  b.id = 'prrefresh';
  b.innerHTML = REFRESH_SVG;
  b.title = prRefreshTitle();
  b.setAttribute('aria-label', 'Refresh pull requests');
  b.disabled = prRefreshing;
  on(b, 'click', (e) => (e.stopPropagation(), refreshPrs()));
  return b;
}
const MIDDLE_HINT = 'Middle click: open all in tabs';
// Middle click on el opens cards' PRs in tabs; the mousedown default (autoscroll) and the event itself (row click, drag) are stopped.
function middleOpen(el, cards) {
  // events from inside a popup (rendered within the chip) keep the browser default: middle click on a PR link opens just that one
  const mine = (e) => e.button === 1 && !e.target.closest('.pop');
  on(el, 'mousedown', (e) => mine(e) && (e.preventDefault(), e.stopPropagation()));
  on(el, 'auxclick', (e) => mine(e) && (e.stopPropagation(), openChipTabs(cards)));
}
let chipNote = ''; // shown as a warn chip when the browser blocked some of the tabs
let chipNoteTimer = 0;
function openChipTabs(cards) {
  const urls = chipUrls(cards);
  // 'noopener' would make window.open return null even on success, hiding a blocked popup: drop the opener link afterwards instead
  const blocked = urls.filter((u) => {
    const w = window.open(u, '_blank');
    if (w) w.opener = null;
    return !w;
  }).length;
  if (!blocked) return;
  chipNote = blocked + ' of ' + urls.length + ' tabs blocked: allow popups for this site';
  clearTimeout(chipNoteTimer);
  chipNoteTimer = setTimeout(() => ((chipNote = ''), renderTop()), 8000);
  renderTop();
}
function renderTop() {
  if (!state) return;
  const top = $('top');
  const keep = top.querySelector('.pop');
  const scroll = keep ? keep.scrollTop : 0;
  top.replaceChildren();
  for (const [key, label, cls] of PR_GROUPS) {
    const cards = prCards().filter((c) => c.state === key);
    const chip = h('div', 'chip ' + cls + (pop === key ? ' open' : ''));
    chip.append(h('b', '', String(cards.length)), h('small', '', label));
    if (pop === key) chip.append(prPop(cards));
    on(chip, 'click', (e) => {
      e.stopPropagation();
      togglePop(key);
    });
    // middle click: open every PR this chip counts in a new tab (no popup, no autoscroll)
    chip.title = MIDDLE_HINT;
    middleOpen(chip, cards);
    on(chip, 'mouseenter', () => hoverIn(key));
    on(chip, 'mouseleave', hoverOut);
    top.append(chip);
  }
  if (chipNote) top.append(h('div', 'chip warn', chipNote));
  const hl = state.health;
  if (hl && (!hl.runner || !hl.discord)) {
    top.append(h('div', 'chip warn', !hl.runner ? 'runner offline' : 'discord offline'));
  }
  top.append(prRefreshBtn(), h('div', 'sp'));

  const openSch = state.schedules.filter((x) => x.status === 'open').length;
  const openTd = state.todos.filter((x) => !x.done).length;
  const sg = h('div', 'sg');
  const cs = h('div', 'chip' + (pop === 'sched' ? ' open' : ''));
  cs.append(h('span', '', '⏰'), h('b', '', String(openSch)), h('small', '', 'Schedules'));
  const ct = h('div', 'chip' + (pop === 'todo' ? ' open' : ''));
  ct.append(h('span', '', '☐'), h('b', '', String(openTd)), h('small', '', 'TODOs'));
  on(cs, 'click', (e) => (e.stopPropagation(), togglePop('sched')));
  on(ct, 'click', (e) => (e.stopPropagation(), togglePop('todo')));
  on(cs, 'mouseenter', () => hoverIn('sched'));
  on(ct, 'mouseenter', () => hoverIn('todo'));
  on(sg, 'mouseenter', () => clearTimeout(hoverTimer)); // the popup is inside sg: crossing the gap to it must cancel the pending close, as it does for PR chips
  on(sg, 'mouseleave', hoverOut);
  sg.append(cs, ct);
  // phone: .sg is hidden (the Owner menu opens these), so the sheet hangs off #top instead
  const sheet = pop === 'sched' ? schedPop() : pop === 'todo' ? todoPop() : null;
  if (sheet) (phone() ? top : sg).append(sheet);
  top.append(sg);

  const q = state.quota;
  if (q) {
    top.append(h('div', 'sep'));
    const use = h('div', 'chip use' + (q.asOf ? ' stale' : ''));
    const d = h('div');
    let line = ' · ' + Math.round(q.percentLeft) + '% left';
    if (q.resetsAt) {
      const when = new Date(q.resetsAt).toLocaleString('en-US', {
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      });
      line += ' · resets ' + when;
    }
    const help = [
      'Orange: quota used, from the left. Green: time left in the window, from the right.',
      'A gap between them: you are using quota slower than time passes.',
      'Red overlap: you are using it faster than time passes, so it would run out before the reset.',
    ];
    if (q.asOf) {
      const at = new Date(q.asOf).toLocaleString('en-US', {
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      });
      line += ' · stale since ' + at;
      help.push('Stale: the quota writer has not updated this since ' + at + '; the numbers are the last known.');
    }
    use.title = help.join('\n');
    // grey = the window, green = how far into it we are, orange = quota used (red when that is ahead of the time that has passed)
    const qb = quotaBar(q.percentLeft, q.resetsAt, q.windowMs, state.now || Date.now());
    const bar = h('div', 'bar');
    // The window's remaining time (green) is drawn from the right, the quota used (orange) from the left: a gap = under budget, and where they
    // overlap (red) the quota is going faster than the clock.
    if (qb.elapsed !== null) {
      const time = h('s');
      time.style.left = qb.elapsed + '%';
      time.style.width = 100 - qb.elapsed + '%';
      bar.append(time);
    }
    const fill = h('i');
    fill.style.width = qb.used + '%';
    bar.append(fill);
    if (qb.over) {
      const over = h('i', 'over');
      over.style.left = qb.elapsed + '%';
      over.style.width = qb.used - qb.elapsed + '%';
      bar.append(over);
    }
    d.append(h('b', '', q.label || '7-day'), document.createTextNode(line), bar);
    use.append(d);
    top.append(use);
    // phones: the top row is hidden in the chat view, so the list footer carries a slim copy (label and bar only)
    const mq = use.cloneNode(true);
    mq.firstChild.removeChild(mq.firstChild.childNodes[1]);
    $('mq').replaceChildren(mq);
  }
  renderHost(); // it follows the open popover
  renderRowPop();
  document.body.classList.toggle('sheetopen', !!sheet && phone());
  top.append(hostEl); // persistent: renderTop rebuilds everything else
  const np = top.querySelector('.pop');
  if (np) np.scrollTop = scroll;
}
const phone = () => matchMedia('(max-width: 760px)').matches;
// Phone: the Schedules/TODOs popover is a bottom sheet (board.css) with this close button; hidden on desktop.
function closeBtn() {
  const b = h('button', 'pclose', '✕');
  b.title = 'Close';
  on(b, 'click', () => {
    pop = '';
    popHover = false;
    rowPop = null;
    renderTop();
  });
  return b;
}
let popHover = false; // the popup was opened by hovering: it closes when the pointer leaves chip and popup
let hoverTimer = 0;
function togglePop(k) {
  rowPop = null;
  if (popHover && pop === k) {
    popHover = false; // a click on a hover-opened popup pins it
    return;
  }
  popHover = false;
  pop = pop === k ? '' : k;
  renderTop();
}
function hoverIn(key) {
  clearTimeout(hoverTimer);
  if (pop === key || (pop && !popHover) || rowPop) return; // already open, or pinned open by a click
  pop = key;
  popHover = true;
  renderTop();
}
function hoverOut() {
  if (!popHover) return;
  clearTimeout(hoverTimer);
  hoverTimer = setTimeout(() => {
    if (!popHover) return;
    pop = '';
    popHover = false;
    renderTop();
  }, 200); // crossing the gap between chip and popup must not close it
}
on(document, 'click', () => {
  if (pop || rowPop) {
    pop = '';
    popHover = false;
    rowPop = null;
    renderTop();
  }
});
on(document, 'keydown', (e) => {
  if (e.key === 'Escape' && (pop || rowPop)) {
    pop = '';
    rowPop = null;
    renderTop();
  }
});
async function signOut() {
  await post('/auth/signout');
  location.reload();
}

function safeUrl(u) {
  return /^https:\/\//i.test(String(u)) ? String(u) : '#';
}
function prPop(cards, title) {
  const p = h('div', 'pop');
  on(p, 'click', (e) => e.stopPropagation());
  if (title) {
    // a thread's own popup (row chip) names itself
    const hd = h('div', 'phd');
    hd.append(h('b', '', title));
    p.append(closeBtn(), hd);
  }
  if (!cards.length) p.append(h('div', 'empty', 'Nothing here'));
  for (const c of cards) {
    const a = h('a', 'pc ' + (c.tone || ''));
    a.href = safeUrl(c.url);
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    const t = h('div', 't');
    const tags = h('span', 'tags', '');
    tags.append(h('span', 'tag ' + (c.tone || ''), c.tag));
    if (c.queued) tags.append(h('span', 'tag te', 'queued')); // queued to merge: after "approved", also on a PR that is not approved
    t.append(h('b', '', String(c.repo).split('/').pop() + '#' + c.number), tags);
    const body = h('div', 'pb');
    const det = h('div', 'm', (c.detail || '') + ' ↗');
    if (c.threadId && session(c.threadId)) {
      // the thread whose session opened the PR, on the detail line (no extra row); the card links to GitHub, so this stops the click
      const th = h('span', 'pthr', '↳ ' + stripIcons(c.threadName || ''));
      th.title = 'Open the thread that opened this PR';
      on(th, 'click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        pop = '';
        rowPop = null;
        select(c.threadId);
      });
      det.prepend(th, document.createTextNode(' · '));
    }
    body.append(t, h('div', 'm', c.title), det);
    // row action in the left column, as in the Schedules popover (docs/ui-standards.md); the result replaces it in place
    const acts = h('div', 'pact');
    if (c.state === 'dismissed' && c.tag === 'dismissed') acts.append(prAction(c, 'restore'));
    // a running review stops only when the label is added, so Dismiss is also the Cancel of a Reviewing card (canDismiss in format.js is the one rule)
    if (canDismiss(c)) acts.append(prAction(c, 'dismiss'));
    a.append(acts);
    a.append(body);
    p.append(a);
  }
  return p;
}

// Dismiss cannot be undone from here: two clicks. Restore is harmless: one click. The card updates on the next feed poll.
// The board shows the state the action is certain to cause at once, so the owner does not wonder "did it work?"; the hub's next
// push (it refreshes the feed right after dismiss and restore) replaces it with the real one.
const EXPECT = {
  dismiss: { state: 'dismissed', tag: 'dismissed', tone: '' },
};
function expectPr(url, run) {
  if (run === 'restore')
    state.prs = state.prs.filter((x) => x.url !== url); // where it lands depends on GitHub: gone until the push
  else if (EXPECT[run]) Object.assign(state.prs.find((x) => x.url === url) || {}, EXPECT[run]);
  renderTop();
}
function prAction(c, run) {
  const stop = run === 'dismiss';
  const el = h('span', stop ? 'x' : 'rs', stop ? '✕ Dismiss' : '↺ Restore');
  const guard = (e) => (e.preventDefault(), e.stopPropagation()); // the card is a link to the PR
  const done = async () => {
    const note = on(h('span', 'note', '…'), 'click', guard);
    el.replaceWith(note);
    const r = await post('/api/review/' + run, { url: c.url });
    note.textContent = r.ok ? (r.data.ok ? '' : '⚠ ') + r.data.text : '⚠ ' + errText(r);
    if (r.ok && r.data.ok) expectPr(c.url, run);
  };
  if (stop) return on(twoClick(el, 'Click again', done), 'click', guard);
  return on(el, 'click', (e) => (guard(e), done()));
}

function popHeader(title) {
  const d = h('div', 'phd');
  d.append(h('b', '', title));
  const lab = h('label');
  const cb = h('input');
  cb.type = 'checkbox';
  cb.checked = hist;
  on(cb, 'change', () => {
    hist = cb.checked;
    renderTop();
  });
  lab.append(cb, document.createTextNode('Show last hour'));
  d.append(lab);
  return d;
}
function groupByThread(items) {
  const ord = ['main', ...orderSessions(state.sessions, state.order).map((x) => x.id)];
  const m = new Map();
  for (const it of items) {
    if (!m.has(it.threadId)) m.set(it.threadId, []);
    m.get(it.threadId).push(it);
  }
  const ids = ord.filter((id) => m.has(id));
  for (const id of m.keys()) if (!ids.includes(id)) ids.push(id);
  return ids.map((id) => [id, m.get(id)]);
}
function threadHead(id, first) {
  const name = threadName(id);
  const hd = h('h4', first ? 'first' : '', name);
  hd.title = name;
  on(hd, 'click', () => {
    if (id === 'main' || session(id)) select(id);
  });
  return hd;
}
// only: a thread id (row chip popup): just that thread's items, no thread heading, the title names the thread and the count
function popBody(title, items, row, only) {
  const p = h('div', 'pop r sheet');
  on(p, 'click', (e) => e.stopPropagation());
  p.append(closeBtn(), popHeader(only === undefined ? title : `${threadName(only)}: ${title} (${items.length})`));
  const groups = groupByThread(items);
  if (!groups.length) p.append(h('div', 'empty', 'Nothing here'));
  groups.forEach(([id, list], i) => {
    if (only === undefined) p.append(threadHead(id, i === 0));
    for (const it of list) p.append(row(it));
  });
  return p;
}
function schedPop(only) {
  const items = ofThread(state.schedules, only)
    .filter((x) => x.status === 'open' || x.status === 'failed' || hist)
    .sort((a, b) => (a.status === 'open' ? 0 : 1) - (b.status === 'open' ? 0 : 1) || a.due - b.due);
  return popBody(
    'Schedules',
    items,
    (it) => {
      const open = it.status === 'open';
      const row = h('div', 'sch' + (open ? '' : ' dim'));
      let actEl;
      if (open) actEl = on(h('span', 'x', '✕ Cancel'), 'click', () => act('/api/schedule/' + it.id + '/cancel'));
      else if (it.status === 'cancelled' || it.status === 'failed')
        actEl = on(h('span', 'rs', it.status === 'failed' ? '↺ Retry' : '↺ Restore'), 'click', () =>
          act('/api/schedule/' + it.id + '/restore'),
        );
      else actEl = h('span', 'x invis', '·');
      const tm = h('span', open ? 'tm' : 'tm dim');
      const icon = h('span', '', open ? '⏰' : it.status === 'fired' ? '✅' : it.status === 'failed' ? '⚠' : '✕');
      if (it.status === 'cancelled' || it.status === 'failed') icon.className = 'redx';
      tm.append(icon, h('i'), h('i'));
      if (open) tm.dataset.due = String(it.due);
      else tm.dataset.since = String(it.closedAt || it.due);
      paintTm(tm);
      const tx = h('span', 'tx t1', it.text);
      tx.title = it.text;
      row.append(actEl, tm, tx);
      return row;
    },
    only,
  );
}
function todoPop(only) {
  const items = ofThread(state.todos, only)
    .filter((x) => !x.done || hist)
    .sort((a, b) => a.created - b.created);
  return popBody(
    'TODOs',
    items,
    (it) => {
      const done = !!it.done;
      const row = h('div', 'sch' + (done ? ' dim' : ''));
      const cb = h('span', 'cb', done ? '☑' : '☐');
      cb.title = done ? 'Mark not done' : 'Mark done';
      on(cb, 'click', () => act('/api/todo/' + it.id + '/done', { done: !done }));
      const tx = h('span', 'tx t1' + (done ? ' strk' : ''), it.text);
      tx.title = it.text;
      row.append(cb, tx);
      return row;
    },
    only,
  );
}
// Row chips (thread list): the same popovers as the top bar, filtered to one thread. Fixed under the chip on desktop; on a phone the .pop rule
// (top-anchored fixed panel, as the top-bar PR popovers) applies. Rebuilt on every feed update so it stays correct while open.
const RP_LABEL = {
  editing: 'Editing',
  pending: 'Pending',
  reviewing: 'Reviewing',
  ready: 'Ready',
  sched: 'Schedules',
  todo: 'TODOs',
};
function rowChip(text, tone, kind, id) {
  const label = RP_LABEL[kind] + (kind === 'sched' || kind === 'todo' ? '' : ' pull requests');
  const el = h('button', 'tag rpc' + (tone ? ' ' + tone : ''), text);
  el.type = 'button';
  el.dataset.rp = kind + ':' + id;
  el.setAttribute('aria-label', `${label} in ${threadName(id)}`);
  on(el, 'click', (e) => {
    e.stopPropagation();
    hideTip();
    const same = rowPop && rowPop.kind === kind && rowPop.id === id;
    rowPop = same ? null : { kind, id };
    pop = '';
    popHover = false;
    renderTop();
  });
  return el;
}
function renderRowPop() {
  const old = document.querySelector('.rowpop');
  const scroll = old ? old.scrollTop : 0;
  if (old) old.remove();
  if (!rowPop || !state) return;
  const { kind, id } = rowPop;
  const anchor = [...document.querySelectorAll('#side [data-rp]')].find((e) => e.dataset.rp === kind + ':' + id);
  let p;
  if (!anchor)
    rowPop = null; // the chip is gone (all done, or the thread closed)
  else if (kind === 'sched') p = schedPop(id);
  else if (kind === 'todo') p = todoPop(id);
  else {
    const cards = (prsByThread(prCards())[id] || {})[kind] || [];
    p = prPop(cards, `${threadName(id)}: ${RP_LABEL[kind]} (${cards.length})`);
  }
  if (!p) return;
  p.classList.add('rowpop');
  document.body.append(p);
  if (!phone()) {
    const r = anchor.getBoundingClientRect();
    const top = r.bottom + 6;
    p.style.position = 'fixed';
    p.style.right = 'auto';
    p.style.left = Math.max(8, Math.min(r.left, innerWidth - p.offsetWidth - 8)) + 'px';
    p.style.top = top + 'px';
    p.style.maxHeight = Math.max(160, innerHeight - top - 12) + 'px';
  }
  p.scrollTop = scroll;
}
on(window, 'resize', () => rowPop && renderRowPop());
on(document, 'scroll', (e) => rowPop && !(e.target.closest && e.target.closest('.rowpop')) && renderRowPop(), true); // the thread list scrolls under the popup: it follows its chip

function paintTm(el) {
  const secs = el.dataset.due
    ? Math.max(0, (Number(el.dataset.due) - now()) / 1000)
    : (now() - Number(el.dataset.since)) / 1000;
  const [a, b] = fmtCountdown(secs);
  const i = el.querySelectorAll('i');
  if (i[0] && i[0].textContent !== a) i[0].textContent = a;
  if (i[1] && i[1].textContent !== b) i[1].textContent = b;
}
setInterval(() => document.querySelectorAll('.tm[data-due], .tm[data-since]').forEach(paintTm), 1000);

// ---------- left list ----------
function tag(text, cls) {
  return h('span', 'tag' + (cls ? ' ' + cls : ''), text);
}
let sidePending = false;
function renderSide() {
  if (!state) return;
  reportHost();
  setTabDot(anyUnread(state.unread, sel, reading()));
  if (dragId) {
    sidePending = true; // a re-render would destroy the row being dragged and end the drag
    return;
  }
  const side = $('side');
  const frag = document.createDocumentFragment();
  const byThread = prsByThread(prCards());
  $('unrb').classList.toggle('on', cfg.unreadOnly);
  if (showMain(unreadOf, sel, cfg.unreadOnly)) {
    const mainSch = state.schedules.filter((x) => x.threadId === 'main' && x.status === 'open').length;
    const mainTd = state.todos.filter((x) => x.threadId === 'main' && !x.done).length;
    const mr = h('div', 's' + (sel === 'main' ? ' sel' : ''));
    const mb = h('div', 'minw0 sp');
    const mm = h('div', 'm');
    mm.append(...prTags(byThread, 'main'), unreadBadge('main'));
    const mt = h('div', 'tr');
    mt.append(
      h('div', 'n', 'Hub (main)'),
      ...voiceChip('main', (state.main && state.main.voice) || 0, (state.main && state.main.voiceRecording) || 0),
      rowChip('⏰ ' + mainSch, '', 'sched', 'main'),
      rowChip('☑ ' + mainTd, '', 'todo', 'main'),
    );
    mb.append(mt, mm);
    mr.append(h('span', 'hd', '#'), mb);
    if (expandedIds(groups(), collapsed).length) mr.append(collapseAllButton());
    on(mr, 'click', () => select('main'));
    frag.append(mr);
  }
  const all = visibleSessions(orderSessions(state.sessions, state.order), unreadOf, sel, cfg.unreadOnly);
  const lay = layout(
    all.map((x) => x.id),
    groups(),
  );
  const row = (id) => sessionRow(session(id), byThread);
  for (const id of lay.loose) frag.append(row(id));
  // the unread filter hides groups it emptied; otherwise empty groups stay (they are drop targets)
  for (const g of lay.groups) if (g.ids.length || !cfg.unreadOnly) frag.append(groupBlock(g, row));
  side.replaceChildren(frag);
  renderRowPop(); // the chip it hangs off was rebuilt
}
const groups = () => state.groups || [];

// ---------- thread groups (hub keeps the groups; this browser keeps which are collapsed) ----------
const COLLAPSED_KEY = 'board.collapsedGroups';
let collapsed = new Set();
try {
  collapsed = new Set(JSON.parse(localStorage.getItem(COLLAPSED_KEY) || '[]'));
} catch {
  /* missing or corrupt: all expanded */
}
function toggleGroup(id) {
  if (!collapsed.delete(id)) collapsed.add(id);
  try {
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...collapsed]));
  } catch {
    /* storage blocked */
  }
  renderSide();
}
function collapseAllButton() {
  const b = h('button', 'ib cag');
  b.title = b.ariaLabel = 'Collapse all groups';
  b.innerHTML =
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></svg>';
  on(b, 'click', (e) => {
    e.stopPropagation(); // not a click on the Hub row
    groups().forEach((g) => collapsed.add(g.id));
    try {
      localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...collapsed]));
    } catch {
      /* storage blocked */
    }
    renderSide();
  });
  return b;
}
async function saveGroups(next) {
  state.groups = next;
  renderSide();
  const r = await post('/api/groups', { groups: next });
  if (!r.ok) {
    localMsg(sel, 'Groups failed: ' + errText(r));
    await loadState();
  }
}
const newGroupId = () => 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
function groupBlock(g, row) {
  const isCollapsed = collapsed.has(g.id);
  const box = h('div', 'grp');
  const hd = h('div', 'gh');
  hd.draggable = true;
  // the total sits right of the name and stays when expanded; unread is right-justified and only while folded
  const c = counts(g.ids, unreadOf);
  const total = h('span', 'ub neutral', String(c.total));
  total.title = c.total + ' thread' + (c.total === 1 ? '' : 's');
  hd.append(h('span', 'gc', isCollapsed ? '▸' : '▾'), h('span', 'gn', g.name), total);
  if (isCollapsed) {
    const un = h('span', 'ub' + (c.unread ? '' : ' hidden'), String(c.unread));
    un.title = c.unread + ' thread' + (c.unread === 1 ? '' : 's') + ' with unread messages';
    hd.append(un);
  }
  on(hd, 'click', () => {
    if (!longPressed) toggleGroup(g.id);
    longPressed = false;
  });
  on(hd, 'dragstart', (e) => {
    hideTip();
    dragId = g.id;
    dragKind = 'group';
    e.dataTransfer.setData('text/plain', g.id);
    e.dataTransfer.effectAllowed = 'move';
    // after the browser took the drag image: fold every group so only group headers are left to place against
    setTimeout(() => ($('side').classList.add('dragg'), hd.classList.add('gdrag')), 0);
  });
  on(hd, 'dragend', () => clearDrop());
  on(hd, 'dragover', (e) => {
    if (!dragId || dragId === g.id) return;
    e.preventDefault();
    clearMarks();
    if (dragKind === 'thread') hd.classList.add('dropin');
    else hd.classList.add(e.clientY > hd.getBoundingClientRect().top + hd.offsetHeight / 2 ? 'dropa' : 'dropb');
  });
  on(hd, 'drop', (e) => {
    e.preventDefault();
    const after = hd.classList.contains('dropa');
    const [id, kind] = [dragId, dragKind];
    clearDrop();
    if (kind === 'group') saveGroups(moveGroup(groups(), id, g.id, after));
    else if (kind === 'thread') saveGroups(moveThread(groups(), id, g.id)); // a collapsed group stays collapsed
  });
  on(hd, 'contextmenu', (e) => {
    e.preventDefault();
    openGroupMenu(g.id, e.clientX, e.clientY);
  });
  let lp = 0;
  on(hd, 'touchstart', (e) => {
    const t = e.touches[0];
    lp = setTimeout(() => {
      longPressed = true;
      openGroupMenu(g.id, t.clientX, t.clientY);
    }, 500);
  });
  for (const ev of ['touchend', 'touchmove', 'touchcancel'])
    on(hd, ev, () => (clearTimeout(lp), longPressed && setTimeout(() => (longPressed = false), 400)));
  box.append(hd);
  if (!isCollapsed) {
    const body = h('div', 'gm');
    body.append(...g.ids.map(row));
    if (!g.ids.length) body.append(h('div', 'ge', 'Empty: drop threads here'));
    box.append(body);
  }
  return box;
}
// a thread dropped on another row: inside a group it joins that group there; outside it leaves its group and takes that place
function dropThread(id, targetId, after) {
  const tg = groupOf(groups(), targetId);
  if (tg) return saveGroups(moveThread(groups(), id, tg.id, targetId, after));
  if (groupOf(groups(), id)) saveGroups(moveThread(groups(), id, null));
  setOrder(dropAt(fullOrder(), id, targetId, after));
}
on($('side'), 'dragover', (e) => {
  if (!dragId || e.target !== $('side')) return;
  e.preventDefault();
  clearMarks();
});
on($('side'), 'drop', (e) => {
  if (!dragId || e.target !== $('side')) return;
  e.preventDefault();
  const [id, kind] = [dragId, dragKind];
  clearDrop();
  if (kind === 'thread')
    saveGroups(moveThread(groups(), id, null)); // empty space below the list: ungroup
  else if (groups().length) saveGroups(moveGroup(groups(), id, groups()[groups().length - 1].id, true));
});
// the open thread in a visible tab is being read: its count is about to clear
const reading = () => document.visibilityState === 'visible' && hold !== sel;
const unreadOf = (id) => (id === sel && reading() ? 0 : (state.unread && state.unread[id]) || 0);
// Desktop app (WebView2 host): report what the owner has not seen so it can badge the tray icon and raise toasts.
// Does nothing in a browser. The host answers with {type:'open', id} when a toast is clicked.
const host = window.chrome && window.chrome.webview;
let hostSnap = null;
function reportHost() {
  if (!host || !state) return;
  const r = hostUpdate(hostSnap, hostRows(state.sessions, unreadOf, sel, reading(), stripIcons));
  hostSnap = r.snap;
  if (r.msg) host.postMessage(r.msg);
}
// An app host asks to open a thread (a tapped toast or notification): the desktop app through chrome.webview, the Android
// app with window.postMessage from its own page. One that arrives before the first state waits for it.
function openFromHost(m) {
  if (!state) {
    pendingOpen = m;
    return;
  }
  const id = openTarget(m, state.sessions);
  if (id) select(id);
}
if (host) host.addEventListener('message', (e) => openFromHost(e.data));
window.addEventListener('message', (e) => {
  if (e.origin === location.origin && e.source === window) openFromHost(e.data);
});
function unreadBadge(id) {
  const n = unreadOf(id);
  return h('span', 'ub' + (n ? '' : ' hidden'), n + ' unread');
}
// Labels for a thread's PRs, written like the background-task label ("+2 bg") and coloured like the PR chips, in the top bar's order: +1 edit (purple), +1 pending (yellow), +1 review (blue), +1 ready (green).
const PR_TAGS = [
  ['editing', 'edit', 'pu', 'Editing'],
  ['pending', 'pending', 'y', 'Pending'],
  ['reviewing', 'review', 'b', 'Being reviewed'],
  ['ready', 'ready', 'g', 'Ready for your review'],
];
function prTags(byThread, id) {
  const t = byThread[id];
  if (!t) return [];
  return PR_TAGS.filter(([k]) => t[k].length).map(([k, label, tone, help]) => {
    const el = rowChip('+' + t[k].length + ' ' + label, tone, k, id);
    el.title = help + ':\n' + t[k].map((c) => c.key + ' ' + c.title).join('\n') + '\n' + MIDDLE_HINT;
    middleOpen(el, t[k]);
    return el;
  });
}
// Microphone chip left of the alarm/checkbox chips: voice messages transcribing plus recordings being made now; nothing at zero. A click opens the thread (the row's own click).
function voiceChip(id, total, recording) {
  if (!total) return [];
  const el = h('button', 'tag rpc vc', '🎙 ' + total);
  el.type = 'button';
  const label = voiceChipLabel(total, recording);
  el.title = label;
  el.setAttribute('aria-label', label + ' in ' + threadName(id));
  return [el];
}
function sessionRow(s, byThread) {
  const shown = rowState(s.state, s.voice || 0);
  const r = h('div', 's ' + shown + (sel === s.id ? ' sel' : ''));
  const body = h('div', 'minw0 sp');
  const m = h('div', 'm');
  const ml = paintModel(tag(modelLine(s.model, s.contextPercent)), s.model);
  ml.title = 'Model and context use';
  m.append(ml);
  if (s.paused) m.append(tag('⏸ ' + (s.held || '')));
  if (s.background) m.append(tag('+' + s.background + ' bg', 'b'));
  m.append(...prTags(byThread, s.id));
  m.append(unreadBadge(s.id));
  const n = h('div', 'n', threadName(s.id));
  n.title = threadName(s.id);
  const tr = h('div', 'tr');
  tr.append(n);
  tr.append(...voiceChip(s.id, s.voice || 0, s.voiceRecording || 0));
  if (s.scheduleCount) tr.append(rowChip('⏰ ' + s.scheduleCount, '', 'sched', s.id));
  if (s.todoCount) tr.append(rowChip('☑ ' + s.todoCount, '', 'todo', s.id));
  body.append(tr, m);
  const dot = h('span', 'dot ' + shown);
  dot.title =
    shown !== s.state ? 'Green: a voice message is being recorded or transcribed' : DOT_HELP[s.state] || s.state;
  r.append(dot, body);
  on(r, 'mouseenter', () => showTip(r, s.lastUserText));
  on(r, 'mouseleave', hideTip);
  on(r, 'click', () => {
    if (!longPressed) select(s.id);
    longPressed = false;
  });
  r.draggable = true;
  on(r, 'dragstart', (e) => {
    hideTip();
    dragId = s.id;
    dragKind = 'thread';
    e.dataTransfer.setData('text/plain', s.id);
    e.dataTransfer.effectAllowed = 'move';
  });
  on(r, 'dragend', () => clearDrop());
  on(r, 'dragover', (e) => {
    if (dragKind !== 'thread' || dragId === s.id) return;
    e.preventDefault();
    const box = r.getBoundingClientRect();
    clearMarks();
    r.classList.add(e.clientY > box.top + box.height / 2 ? 'dropa' : 'dropb');
  });
  on(r, 'drop', (e) => {
    e.preventDefault();
    const after = r.classList.contains('dropa');
    const id = dragId;
    const dragKindWas = dragKind;
    clearDrop();
    if (id && dragKindWas === 'thread') dropThread(id, s.id, after);
  });
  on(r, 'contextmenu', (e) => {
    e.preventDefault();
    hideTip();
    openMenu(s.id, e.clientX, e.clientY);
  });
  let lp = 0;
  on(r, 'touchstart', (e) => {
    const t = e.touches[0];
    lp = setTimeout(() => {
      longPressed = true;
      openMenu(s.id, t.clientX, t.clientY);
    }, 500);
  });
  for (const ev of ['touchend', 'touchmove', 'touchcancel'])
    on(r, ev, () => (clearTimeout(lp), longPressed && setTimeout(() => (longPressed = false), 400))); // after the click that follows
  return r;
}
// hover preview of the thread's last message from the user
const tip = h('div', 'tip hidden');
document.body.append(tip);
let tipTimer = 0;
function hideTip() {
  clearTimeout(tipTimer);
  tip.classList.add('hidden');
}
function showTip(row, text) {
  hideTip();
  if (!text || matchMedia('(hover: none)').matches) return; // touch fires mouseenter on tap and never mouseleave: the tip would stay
  tipTimer = setTimeout(() => {
    tip.textContent = '';
    tip.append(h('b', '', 'You: '), document.createTextNode(text.length > 160 ? text.slice(0, 160) + '…' : text));
    tip.classList.remove('hidden');
    const b = row.getBoundingClientRect();
    tip.style.left = b.right + 8 + 'px';
    tip.style.top = Math.max(0, Math.min(b.top, innerHeight - tip.offsetHeight - 4)) + 'px';
  }, 350);
}
let longPressed = false;
function clearMarks() {
  for (const e of document.querySelectorAll('.dropa, .dropb, .dropin')) e.classList.remove('dropa', 'dropb', 'dropin');
}
function clearDrop() {
  dragId = '';
  dragKind = '';
  $('side').classList.remove('dragg');
  for (const e of document.querySelectorAll('.gdrag')) e.classList.remove('gdrag');
  clearMarks();
  if (sidePending) {
    sidePending = false;
    renderSide();
  }
}
// every open thread in list order: the stored order may lack threads the owner never moved
const fullOrder = () => orderSessions(state.sessions, state.order).map((x) => x.id);
// the order is the owner's: set locally at once, then on the hub (which pushes it back)
async function setOrder(order) {
  state.order = order;
  renderSide();
  const r = await post('/api/order', { order });
  if (!r.ok) {
    localMsg(sel, 'Reorder failed: ' + errText(r));
    await loadState();
  }
}

// right-click (long-press on touch) menu of a thread row
const menu = h('div', 'ctx hidden');
document.body.append(menu);
function closeMenu() {
  menu.classList.add('hidden');
  menu.replaceChildren();
}
function openMenu(id, x, y) {
  const s = session(id);
  if (!s) return;
  const item = (label, fn, cls) => on(h('button', 'btn' + (cls ? ' ' + cls : ''), label), 'click', fn);
  const edge = (e) => () => (closeMenu(), setOrder(moveEdge(fullOrder(), id, e)));
  const rename = () => {
    const inp = h('input');
    inp.maxLength = 100;
    inp.value = stripIcons(s.name);
    on(inp, 'keydown', (e) => {
      if (e.key !== 'Enter') return;
      const name = inp.value.trim();
      closeMenu();
      if (name) act('/api/rename', { threadId: id, name });
    });
    menu.replaceChildren(inp);
    inp.focus();
    inp.select();
  };
  const items = [item('Rename', rename)];
  if (state.discordGuildId) {
    const a = h('a', 'btn', 'Open in Discord');
    a.href = 'https://discord.com/channels/' + encodeURIComponent(state.discordGuildId) + '/' + encodeURIComponent(id);
    a.target = '_blank';
    a.rel = 'noopener';
    items.push(on(a, 'click', closeMenu));
  }
  items.push(item('Move to top', edge('top')), item('Move to bottom', edge('bottom')));
  items.push(item('Group…', () => groupPicker(id, x, y)));
  items.push(
    twoClick(h('button', 'btn dng', 'Close'), 'Click again to close', () => {
      closeMenu();
      post('/api/send', { threadId: id, text: '!close' });
    }),
  );
  menu.replaceChildren(...items);
  menu.classList.remove('hidden');
  menu.style.left = Math.max(0, Math.min(x, innerWidth - menu.offsetWidth - 4)) + 'px';
  menu.style.top = Math.max(0, Math.min(y, innerHeight - menu.offsetHeight - 4)) + 'px';
}
// a text box in the menu: Enter confirms, a blank or unchanged name does nothing
function nameMenu(x, y, text, ok) {
  const inp = h('input');
  inp.maxLength = 40;
  inp.value = text;
  on(inp, 'keydown', (e) => {
    if (e.key !== 'Enter') return;
    const v = inp.value.trim();
    closeMenu();
    if (v) ok(v);
  });
  menu.replaceChildren(inp);
  menu.classList.remove('hidden');
  menu.style.left = Math.max(0, Math.min(x, innerWidth - menu.offsetWidth - 4)) + 'px';
  menu.style.top = Math.max(0, Math.min(y, innerHeight - menu.offsetHeight - 4)) + 'px';
  inp.focus();
  inp.select();
}
// "Group…" of a thread's menu: pick a group, a new one, or none (the way to group on touch screens)
function groupPicker(id, x, y) {
  const cur = groupOf(groups(), id);
  const pick = (gid) => () => (closeMenu(), saveGroups(moveThread(groups(), id, gid)));
  const b = (label, fn) => on(h('button', 'btn', label), 'click', fn);
  const items = groups()
    .filter((g) => !cur || g.id !== cur.id)
    .map((g) => b('→ ' + g.name, pick(g.id)));
  items.push(
    b('New group…', () =>
      nameMenu(x, y, '', (name) => {
        const gid = newGroupId();
        saveGroups(moveThread(addGroup(groups(), gid, name), id, gid));
      }),
    ),
  );
  if (cur) items.push(b('Remove from ' + cur.name, pick(null)));
  menu.replaceChildren(...items);
}
// right-click / long-press menu of a group header
function openGroupMenu(gid, x, y) {
  const list = groups();
  const i = list.findIndex((g) => g.id === gid);
  if (i < 0) return;
  const b = (label, fn, cls) => on(h('button', 'btn' + (cls ? ' ' + cls : ''), label), 'click', fn);
  const shift = (d) => () => (closeMenu(), saveGroups(moveGroup(list, gid, list[i + d].id, d > 0)));
  const items = [b('Rename', () => nameMenu(x, y, list[i].name, (n) => saveGroups(renameGroup(groups(), gid, n))))];
  if (i > 0) items.push(b('Move up', shift(-1)));
  if (i < list.length - 1) items.push(b('Move down', shift(1)));
  items.push(b('Delete group (keeps threads)', () => (closeMenu(), saveGroups(deleteGroup(groups(), gid))), 'dng'));
  menu.replaceChildren(...items);
  menu.classList.remove('hidden');
  menu.style.left = Math.max(0, Math.min(x, innerWidth - menu.offsetWidth - 4)) + 'px';
  menu.style.top = Math.max(0, Math.min(y, innerHeight - menu.offsetHeight - 4)) + 'px';
}
on($('newg'), 'click', (e) => {
  const r = e.currentTarget.getBoundingClientRect();
  nameMenu(r.left, r.bottom + 4, '', (name) => saveGroups(addGroup(groups(), newGroupId(), name)));
});
on(document, 'mousedown', (e) => menu.contains(e.target) || closeMenu());
on(document, 'touchstart', (e) => menu.contains(e.target) || closeMenu());
on(document, 'keydown', (e) => e.key === 'Escape' && closeMenu());
// typing anywhere on the board starts a message: a printable key outside a field moves focus to the composer first
on(document, 'keydown', (e) => {
  if (!ui || e.ctrlKey || e.metaKey || e.altKey || e.isComposing || e.key.length !== 1) return;
  const t = e.target;
  if (t instanceof HTMLElement && (t.closest('input, textarea, select, button, [contenteditable]') || menu.contains(t)))
    return;
  ui.ta.focus();
});
on($('side'), 'scroll', closeMenu);

// ---------- chat pane ----------
// Narrow screens show the thread list or the chat, never both (see the max-width media query in board.css).
// The browser back button returns from the chat to the list.
function showChat(open) {
  const was = document.body.classList.contains('inchat');
  document.body.classList.toggle('inchat', open);
  if (open && !was && matchMedia('(max-width: 760px)').matches) history.pushState({ chat: 1 }, '');
}
addEventListener('popstate', () => document.body.classList.remove('inchat'));
let ui = null;
function buildChat() {
  if (ui) return;
  const chat = $('chat');
  const ch = h('div');
  ch.id = 'ch';
  const back = on(h('button', 'ib back', '‹'), 'click', () => {
    if (history.state && history.state.chat) history.back();
    else showChat(false);
  });
  back.title = 'Back to threads';
  const title = h('h3');
  const typ = h('span', 'typ');
  const stop = on(h('button', 'btn dng', 'Stop'), 'click', () => post('/api/stop', { threadId: sel }));
  const model = h('span', 'typ');
  const pause = on(h('button', 'ib'), 'click', () => {
    const s = session(sel);
    sendCmd(s && s.paused ? '!resume' : '!pause');
  });
  const compact = on(h('button', 'btn', 'Compact'), 'click', () => sendCmd('!compact'));
  compact.title = 'Compact the session context (!compact: dump, handoff note, compact, continue)';
  const close = twoClick(h('button', 'btn dng', 'Close'), 'Click again to close', () => sendCmd('!close'));
  close.title = 'End the session and archive the thread (!close)';
  ch.append(back, title, model, typ, h('div', 'sp'), compact, close, stop);
  const msgs = h('div');
  msgs.id = 'msgs';
  const comp = h('div');
  comp.id = 'comp';
  const recSlot = h('div');
  const box = h('div', 'box');
  const attach = h('button', 'ib', '＋');
  attach.title = 'Attach files';
  const fin = h('input', 'hidden');
  fin.type = 'file';
  fin.multiple = true;
  on(attach, 'click', () => fin.click());
  on(fin, 'change', () => {
    for (const f of fin.files) addFile(sel, f);
    fin.value = '';
  });
  const chips = h('div', 'chips');
  const ta = h('textarea');
  ta.placeholder = 'Message';
  ta.rows = 1;
  on(ta, 'keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      doSend();
    }
  });
  on(ta, 'paste', (e) => {
    const fl = [...((e.clipboardData && e.clipboardData.files) || [])];
    if (!fl.length) return; // plain text pastes as usual
    e.preventDefault();
    for (const f of fl) addFile(sel, f);
  });
  const mic = h('button', 'ib mic', '🎙');
  mic.title = 'Record a voice message (Done sends it)';
  on(mic, 'click', onMic);
  const send = on(h('button', 'btn pri', 'Send'), 'click', doSend);
  box.append(attach, pause, mic, chips, ta, send, fin);
  const act = h('div', 'act');
  comp.append(act, recSlot, box);
  const jump = on(h('button', 'jump hidden', '↓ Jump to latest'), 'click', () => {
    stick = true;
    divPin = false;
    msgs.scrollTop = msgs.scrollHeight;
    updateJump();
  });
  chat.append(ch, msgs, comp, jump);
  on(msgs, 'scroll', () => {
    stick = msgs.scrollHeight - msgs.scrollTop - msgs.clientHeight < STICK;
    markAnchor();
    updateJump();
  });
  // the pane shrinks or grows after a scroll (the "is working" line appears, the composer returns to one line): stay at the bottom
  new ResizeObserver(settle).observe(msgs);
  // the owner takes over the scroll: the "New" line is no longer re-aligned when something above it grows
  for (const ev of ['wheel', 'touchstart', 'pointerdown'])
    msgs.addEventListener(ev, () => (divPin = false), { passive: true });
  ui = { jump, comp, title, model, typ, pause, compact, close, stop, msgs, act, recSlot, chips, ta, mic, send };
  renderChips();
}
function renderTitle() {
  if (!ui) return;
  const s = session(sel);
  ui.title.textContent = threadName(sel);
  ui.model.textContent = s ? modelLine(s.model, s.contextPercent) : '';
  ui.model.style.color = (s && modelColor(cfg, s.model)) || '';
  ui.stop.classList.toggle('invis', !(s && s.state === 'running'));
  for (const b of [ui.pause, ui.compact, ui.close]) b.classList.toggle('hidden', !s);
  ui.pause.textContent = s && s.paused ? '▶️' : '⏸️';
  ui.pause.title =
    s && s.paused ? 'Resume' + (s.held ? ' (' + s.held + ' held)' : '') : 'Pause: messages are queued until you resume';
  ui.send.textContent = s && s.paused ? '⏸ Queue' : 'Send';
  ui.typ.textContent = typing.has(sel) ? 'typing…' : '';
  // like Discord's "is typing…": visible above the composer while a turn or background tasks run
  const parts = [];
  if (s && s.state === 'running') parts.push((state.botName || 'claude') + ' is working');
  if (s && s.paused) parts.push('⏸ Paused: messages are queued' + (s.held ? ' (' + s.held + ' held)' : ''));
  if (s && s.background) parts.push(s.background + ' background task' + (s.background > 1 ? 's' : '') + ' running');
  ui.act.textContent = parts.join(' · ');
  ui.act.classList.toggle('on', parts.length > 0);
}
function select(id, stayInList) {
  if (ui) drafts.set(sel, ui.ta.value);
  sel = id;
  openedFor = null;
  divider = '';
  divEl = null;
  hold = '';
  if (ui) ui.ta.value = drafts.get(id) ?? '';
  pop = '';
  hideTip();
  if (!stayInList) showChat(true);
  renderTop();
  renderSide();
  renderTitle();
  renderChips();
  if (chats.has(id)) renderMsgs();
  else {
    msgEls.clear();
    ui.msgs.replaceChildren();
  }
  loadChat(id);
  if (matchMedia('(pointer: fine)').matches) ui.ta.focus({ preventScroll: true }); // type straight away
}

async function loadChat(id) {
  if (!ui) return;
  const buf = [];
  loading.set(id, buf);
  const r = await api('/api/chat/' + encodeURIComponent(id));
  loading.delete(id);
  if (!r.ok || !Array.isArray(r.data)) {
    if (sel === id && !chats.has(id))
      ui.msgs.replaceChildren(h('div', 'muted', 'Could not load messages: ' + errText(r)));
    return;
  }
  const list = r.data.slice();
  for (const m of buf) upsert(list, m);
  const locals = (chats.get(id) || []).filter((m) => m.id.startsWith('local-'));
  chats.set(id, list.concat(locals));
  if (sel === id) renderMsgs();
}
function upsert(list, m) {
  const i = list.findIndex((x) => x.id === m.id);
  if (i >= 0) list[i] = m;
  else list.push(m);
}
function onChat(m) {
  if (loading.has(m.threadId)) loading.get(m.threadId).push(m);
  const list = chats.get(m.threadId);
  if (!list) return;
  upsert(list, m);
  if (m.threadId === sel) {
    paintMsg(m);
    markRead();
  }
}
function renderMsgs() {
  const list = chats.get(sel) || [];
  if (openedFor !== sel) {
    // the first render of an opened thread: the "New" line sits above the first message not read yet
    openedFor = sel;
    const u = unreadFrom(list, prefs.read[sel]);
    divider = u.index >= 0 ? list[u.index].id : '';
  }
  msgEls.clear();
  grow.disconnect();
  ui.msgs.replaceChildren();
  divEl = null;
  for (const m of list) paintMsg(m, true);
  divPin = !!divEl;
  stick = !divEl;
  if (divEl) scrollToDivider();
  else ui.msgs.scrollTop = ui.msgs.scrollHeight;
  updateJump();
  markRead();
}
function newLine() {
  const d = h('div', 'newline');
  d.append(h('span', '', 'New'));
  return d;
}
function scrollToDivider() {
  const box = ui.msgs;
  box.scrollTop += divEl.getBoundingClientRect().top - box.getBoundingClientRect().top - 8;
}
// moves the "New" line above message `id`
function placeDivider(id) {
  const el = msgEls.get(id);
  if (!el) return;
  if (divEl) divEl.remove();
  divider = id;
  divEl = newLine();
  el.before(divEl);
}
const lastRead = (list) => list.findLast((m) => !m.id.startsWith('local-'));
function syncUnread() {
  const n = unreadFrom(chats.get(sel) || [], prefs.read[sel]).count;
  if (!state.unread) state.unread = {};
  if (n) state.unread[sel] = n;
  else delete state.unread[sel];
  renderSide();
}
// reading rule: the open thread in a visible tab (and not held unread) is read up to its last message
function markRead() {
  if (!ui || !reading() || openedFor !== sel) return;
  const list = chats.get(sel);
  const last = list && lastRead(list);
  if (!last || (prefs.read[sel] && prefs.read[sel].id === last.id)) return;
  prefs.read[sel] = { id: last.id, t: last.t };
  syncUnread();
  post('/api/read', { threadId: sel, upTo: last.id });
}
function markUnread(m) {
  const list = chats.get(sel);
  const prev = list
    .slice(
      0,
      list.findIndex((x) => x.id === m.id),
    )
    .findLast((x) => !x.id.startsWith('local-'));
  hold = sel;
  placeDivider(m.id);
  if (prev) prefs.read[sel] = { id: prev.id, t: prev.t };
  else delete prefs.read[sel];
  syncUnread();
  post('/api/read', { threadId: sel, upTo: prev ? prev.id : null, force: true });
}
// back in the tab: what arrived meanwhile gets its "New" line, then counts as read
on(document, 'visibilitychange', () => {
  if (!ui || !state) return;
  if (reading() && openedFor === sel) {
    const list = chats.get(sel) || [];
    const u = unreadFrom(list, prefs.read[sel]);
    if (u.index >= 0) {
      placeDivider(list[u.index].id);
      divPin = true;
      scrollToDivider();
    }
    markRead();
  }
  renderSide();
});
function paintMsg(m, bulk) {
  const box = ui.msgs;
  const near = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  const el = msgEl(m);
  const old = msgEls.get(m.id);
  if (old) grow.unobserve(old);
  if (old && old.isConnected) old.replaceWith(el);
  else {
    if (m.id === divider && !(divEl && divEl.isConnected)) box.append((divEl = newLine()));
    box.append(el);
  }
  msgEls.set(m.id, el);
  grow.observe(el);
  // follow new messages when already at the bottom, and always for what the owner just sent
  if (!bulk && (near || m.role === 'user' || m.role === 'voice')) {
    divPin = false;
    box.scrollTop = box.scrollHeight;
  }
  updateJump();
}
const STICK = 80; // px from the bottom that still counts as "at the bottom"
let stick = true; // the chat is at the bottom: it follows size changes (a late "is working" line, a growing image)
let divPin = false; // the thread opened on its "New" line: that line stays put while images above it load
// Anything in the chat changes size (an image arrives, a font loads, the pane resizes): keep the owner's place. Never moves a chat scrolled up.
function settle() {
  if (!ui) return;
  if (divPin && divEl && divEl.isConnected) scrollToDivider();
  else if (stick) ui.msgs.scrollTop = ui.msgs.scrollHeight;
  else if (anchor && anchor.isConnected) {
    // scrolled up: what grew above the first message in view pushes it down; scroll by the same amount (browser scroll anchoring does not do this reliably)
    const d = anchor.getBoundingClientRect().top - ui.msgs.getBoundingClientRect().top - anchorOff;
    if (Math.abs(d) > 0.5) ui.msgs.scrollTop += d;
  }
  updateJump();
}
let anchor = null; // the first message in view and its offset from the top of the chat, kept up to date while the owner scrolls
let anchorOff = 0;
function markAnchor() {
  const bt = ui.msgs.getBoundingClientRect().top;
  anchor = [...ui.msgs.children].find((e) => e.getBoundingClientRect().top >= bt) || null;
  anchorOff = anchor ? anchor.getBoundingClientRect().top - bt : 0;
}
const grow = new ResizeObserver(settle); // one per message element
// "jump to latest" overlay: shown while the chat is scrolled up
function updateJump() {
  if (!ui) return;
  const b = ui.msgs;
  const away = b.scrollHeight - b.scrollTop - b.clientHeight > 200;
  ui.jump.classList.toggle('hidden', !away);
  ui.jump.style.bottom = ui.comp.offsetHeight + 14 + 'px';
}
function localMsg(threadId, text) {
  const m = { id: 'local-' + ++localN, threadId, role: 'system', text, t: now() };
  if (!chats.has(threadId)) chats.set(threadId, []);
  chats.get(threadId).push(m);
  if (threadId === sel) paintMsg(m);
}

// markdown -> DOM; every string goes in through textContent, links only via parser-validated http(s) hrefs
function inlines(el, list) {
  for (const n of list) {
    if (n.t === 'text') el.append(document.createTextNode(n.v));
    else if (n.t === 'code') el.append(h('code', '', n.v));
    else if (n.t === 'a') {
      const a = h('a');
      a.href = n.href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      inlines(a, n.c);
      el.append(a);
    } else {
      const e = h(n.t === 'b' ? 'strong' : 'em');
      inlines(e, n.c);
      el.append(e);
    }
  }
}
function blocks(el, list) {
  for (const b of list) {
    if (b.t === 'p') inlines(el.appendChild(h('p')), b.c);
    else if (b.t === 'h') inlines(el.appendChild(h('h' + Math.min(6, b.n + 2))), b.c);
    else if (b.t === 'code') el.append(h('pre', '', b.text));
    else if (b.t === 'hr') el.append(h('hr'));
    else if (b.t === 'quote') blocks(el.appendChild(h('blockquote')), b.c);
    else if (b.t === 'ul' || b.t === 'ol') {
      const l = el.appendChild(h(b.t));
      for (const it of b.items) {
        const li = l.appendChild(h('li'));
        inlines(li, it.c);
        blocks(li, it.sub);
      }
    } else if (b.t === 'table') {
      const t = h('table');
      const row = (cells, tag) => {
        const tr = t.appendChild(h('tr'));
        cells.forEach((c, i) => {
          const td = tr.appendChild(h(tag));
          if (b.align[i]) td.style.textAlign = b.align[i];
          inlines(td, c);
        });
      };
      row(b.head, 'th');
      for (const r of b.rows) row(r, 'td');
      el.appendChild(h('div', 'tw')).append(t);
    }
  }
}
function md(el, text) {
  el.classList.add('md');
  blocks(el, parseBlocks(text));
}
function when(m) {
  const ms = now() - m.t;
  return ms < 5000 ? 'now' : fmtAgo(ms) + ' ago';
}
function msgEl(m) {
  const el = bodyEl(m);
  if (UNREAD_ROLES.includes(m.role) && !m.id.startsWith('local-')) {
    el.classList.add('mm');
    const b = on(h('button', 'mu', 'Mark unread'), 'click', () => markUnread(m));
    b.title = 'Mark unread from here';
    el.append(b);
  }
  return el;
}
function bodyEl(m) {
  if (m.role === 'inject') {
    const d = h('div', 'inj', '⚡ ');
    // machine notices name PRs by URL: make them links (https only)
    m.text.split(/(https:\/\/\S+)/).forEach((part, i) => {
      if (i % 2 === 0) return d.append(document.createTextNode(part));
      const a = h('a', '', part);
      a.href = part;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      d.append(a);
    });
    return d;
  }
  if (m.role === 'system') {
    const a = h('div', 'act');
    md(a, m.text);
    return a;
  }
  if (m.role === 'question') return qCard(m);
  const user = m.role === 'user' || m.role === 'voice';
  const el = h('div', 'msg ' + (user ? 'u' : 'a'));
  const who =
    (user ? 'you' : (state && state.botName) || 'claude') +
    ' · ' +
    when(m) +
    (m.origin === 'discord' ? ' · discord' : '');
  el.append(h('div', 'w', who));
  const body = h('div', 'body');
  if (m.role === 'voice') {
    body.append(document.createTextNode('🎙 voice message'));
    if (m.pending) body.append(document.createTextNode(' · '), h('span', 'pendtx', 'transcribing…'));
    else if (m.text) body.append(document.createTextNode(' · ' + m.text));
    const audio = voiceDownload(m);
    if (audio) {
      // the recording is still on the hub: the owner can take the audio now instead of waiting for the transcript
      const dl = h('a', 'dl', '⬇ audio');
      dl.href = audio;
      dl.setAttribute('download', '');
      dl.title = 'Download the recording as it is (no quality loss)';
      const chip = h('span', 'att');
      chip.append(dl);
      body.append(document.createTextNode(' '), chip);
    }
  } else md(body, m.text);
  el.append(body);
  if (m.files && m.files.length) {
    const f = h('div', 'files');
    m.files.forEach((x, n) => {
      const src = fileUrl(m.threadId, m.id, n);
      if (!isImage(x.name)) {
        // a chip that opens the file in a new tab, plus a download link (the hub serves it by message and index, never by path)
        const c = fileChip(x, src);
        const chip = h('span', 'att');
        const open = h('a', null, c.label);
        open.href = src;
        open.target = '_blank';
        open.rel = 'noopener noreferrer';
        const dl = h('a', 'dl', '⬇');
        dl.href = c.download;
        dl.setAttribute('download', x.name);
        dl.title = 'Download ' + x.name;
        chip.append(open, dl);
        return f.append(chip);
      }
      // a thumbnail: a plain click opens the in-app viewer; a middle or modified click is still a link that opens a new tab
      const a = h('a', 'thumb');
      a.href = src;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.setAttribute('aria-label', 'View image ' + x.name);
      if (x.w && x.h) {
        a.dataset.w = x.w;
        a.dataset.h = x.h;
      }
      on(a, 'click', (e) => {
        if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        viewImage(a);
      });
      const img = h('img');
      img.src = src;
      img.alt = x.name;
      img.title = x.name;
      img.loading = 'lazy';
      if (x.w && x.h) {
        // the hub knows the size: reserve the final box (scaled into 260 x 180) so nothing moves when the bytes arrive
        img.style.width = Math.round(Math.min(x.w, 260, (180 * x.w) / x.h)) + 'px';
        img.style.aspectRatio = x.w + ' / ' + x.h;
      }
      on(img, 'load', () => updateJump());
      a.append(img);
      f.append(a);
    });
    el.append(f);
  }
  return el;
}

// ---------- image viewer (the scale it opens at is a board setting; the last scale used stays on this device) ----------
const LAST_KEY = 'board.imageLast';
function viewImage(a) {
  let last = null;
  try {
    last = parseLast(localStorage.getItem(LAST_KEY));
  } catch {
    /* storage blocked */
  }
  const thumbs = [...$('msgs').querySelectorAll('a.thumb')];
  const items = thumbs.map((t) => {
    const src = t.getAttribute('href');
    return {
      src,
      dl: src + '?dl=1',
      name: t.querySelector('img')?.alt || 'image',
      w: +t.dataset.w || 0,
      h: +t.dataset.h || 0,
      el: t,
    };
  });
  openViewer({
    items,
    index: Math.max(0, thumbs.indexOf(a)),
    mode: cfg.imageScale,
    last,
    onScale: (v) => {
      try {
        localStorage.setItem(LAST_KEY, String(v));
      } catch {
        /* storage blocked */
      }
    },
  });
}

function qCard(m) {
  const root = h('div', 'q');
  const q = m.question;
  if (!q || !Array.isArray(q.questions)) return h('div', 'act', m.text || '');
  // an answered or closed question stays on the card: its choices show (read-only) whenever the thread is opened again
  const given = m.answers || null;
  const locked = !!(given || m.closed);
  const picks = q.questions.map((qq) => {
    const pk = { sel: new Set(), other: '' };
    if (given && given[qq.question]) {
      const s = splitAnswer(
        given[qq.question],
        qq.options.map((o) => o.label),
      );
      s.chosen.forEach((l) => pk.sel.add(l));
      pk.other = s.other;
    }
    return pk;
  });
  const sync = [];
  const submit = h('button', 'btn pri', 'Submit answer');
  const note = h('span', 'note');
  const ready = () => picks.every((p) => p.sel.size || p.other.trim());
  const refresh = () => {
    sync.forEach((f) => f());
    submit.disabled = !ready();
  };
  q.questions.forEach((qq, qi) => {
    const pk = picks[qi];
    const p = h('p');
    p.append(h('b', '', (qq.header ? qq.header + ': ' : '') + qq.question));
    root.append(p);
    for (const o of qq.options) {
      const d = h('div', 'opt' + (qq.multiSelect ? ' multi' : ''));
      const t = h('div');
      t.append(document.createTextNode(o.label));
      if (o.description) t.append(h('small', '', o.description));
      d.append(h('i'), t);
      on(d, 'click', () => {
        if (qq.multiSelect) {
          if (!pk.sel.delete(o.label)) pk.sel.add(o.label);
        } else {
          pk.sel.clear();
          pk.sel.add(o.label);
          pk.other = '';
        }
        refresh();
      });
      sync.push(() => d.classList.toggle('on', pk.sel.has(o.label)));
      root.append(d);
    }
    const od = h('div', 'opt' + (qq.multiSelect ? ' multi' : ''));
    const inp = h('input');
    inp.type = 'text';
    inp.placeholder = 'Other…';
    inp.value = pk.other;
    on(inp, 'input', () => {
      pk.other = inp.value;
      if (!qq.multiSelect && inp.value.trim()) pk.sel.clear();
      refresh();
    });
    od.append(h('i'), inp);
    sync.push(() => {
      od.classList.toggle('on', !!pk.other.trim());
      if (!pk.other && inp.value) inp.value = '';
    });
    root.append(od);
  });
  const row = h('div', 'row');
  const when = h('div', 'qtime');
  const tick = () => {
    if (when.dataset.live && !when.isConnected) return clearInterval(Number(when.dataset.live)); // the card was re-rendered
    const d = deadline(q.expiresAt, Date.now(), !!m.expired, m.t);
    when.textContent = d.text;
    when.classList.toggle('amber', d.amber);
  };
  if (q.expiresAt) {
    tick();
    if (!locked) {
      when.dataset.live = String(setInterval(tick, 10_000)); // the text changes once a minute; 10 s keeps it on the minute
      root.append(when);
    }
  }
  on(submit, 'click', async () => {
    submit.disabled = true;
    const answers = {};
    q.questions.forEach((qq, qi) => {
      const pk = picks[qi];
      const vals = [...pk.sel];
      if (pk.other.trim()) vals.push(pk.other.trim());
      answers[qq.question] = vals.join(', ');
    });
    const r = await post('/api/answer', { threadId: m.threadId, requestId: q.requestId, answers });
    if (r.ok && r.data && r.data.ok) {
      note.textContent = 'Answered';
      root.classList.add('done');
      root.querySelectorAll('input').forEach((i) => (i.disabled = true));
    } else if (r.ok && r.data && r.data.expired) {
      note.textContent = 'This question expired';
      root.classList.add('done', 'expired');
      submit.hidden = true;
    } else if (r.ok) {
      note.textContent = 'No longer open';
    } else {
      note.textContent = errText(r); // refused or not delivered: the question may still be open, so allow a retry
      submit.disabled = false;
    }
  });
  row.append(submit, note);
  root.append(row);
  refresh();
  if (locked) {
    root.classList.add('done');
    root.querySelectorAll('input').forEach((i) => (i.disabled = true));
    submit.hidden = true;
    note.textContent = given ? 'Answered' : 'No longer open';
    if (m.expired) {
      root.classList.add('expired');
      note.textContent = q.expiresAt ? deadline(q.expiresAt, Date.now(), true, m.t).text : 'Expired: no answer';
    }
  }
  return root;
}

// ---------- composer ----------
function chipsFor(tid) {
  if (!files.has(tid)) files.set(tid, []);
  return files.get(tid);
}
function renderChips() {
  if (!ui) return;
  ui.chips.replaceChildren();
  const list = chipsFor(sel);
  for (const c of list) {
    let label = c.name;
    if (c.kind === 'drop') label = '🗄 file in drop · ' + c.name;
    else if (c.kind === 'busy') label = c.note + ' ' + c.name;
    else if (c.kind === 'err') label = c.name + ': ' + c.err;
    const el = h('span', 'att' + (c.kind === 'err' ? ' err' : ''), label);
    if (c.kind !== 'busy') {
      const x = h('u', '', '✕');
      on(x, 'click', () => {
        list.splice(list.indexOf(c), 1);
        renderChips();
      });
      el.append(x);
    }
    ui.chips.append(el);
  }
  ui.send.disabled = list.some((c) => c.kind === 'busy');
}
async function addFile(tid, file) {
  const list = chipsFor(tid);
  const it = { kind: 'busy', name: file.name, note: 'uploading' };
  list.push(it);
  renderChips();
  const refresh = () => sel === tid && renderChips();
  try {
    let blob = file;
    let name = file.name;
    if (file.size > MAX_HUB_UPLOAD && typeof CompressionStream === 'function') {
      it.note = 'compressing';
      refresh();
      const gz = await new Response(file.stream().pipeThrough(new CompressionStream('gzip'))).blob();
      if (gz.size <= MAX_HUB_UPLOAD) {
        blob = gz;
        name += '.gz';
      }
    }
    it.note = 'uploading';
    refresh();
    if (blob.size <= MAX_HUB_UPLOAD) {
      const r = await api('/api/upload?threadId=' + encodeURIComponent(tid) + '&name=' + encodeURIComponent(name), {
        method: 'POST',
        raw: blob,
      });
      if (!r.ok) throw new Error(errText(r));
      Object.assign(it, { kind: 'file', handle: r.data.handle, name: r.data.name });
    } else {
      // no client hash: the drop computes sha256 while receiving and returns it
      const t = await post('/api/drop-token', {
        threadId: tid,
        op: 'upload',
        file: { name: file.name, size: file.size },
      });
      if (!t.ok) throw new Error(errText(t));
      const res = await fetch(String(t.data.url).replace(/\/+$/, '') + '/upload', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + t.data.token, 'Content-Type': 'application/octet-stream' },
        body: file,
      });
      let ref = null;
      try {
        ref = await res.json();
      } catch {
        /* no body */
      }
      if (!res.ok) throw new Error((ref && ref.error) || 'drop upload failed (' + res.status + ')');
      Object.assign(it, {
        kind: 'drop',
        name: (ref && ref.name) || file.name,
        ref: { size: file.size, sha256: ref && ref.sha256, folder: t.data.folder },
      });
    }
  } catch (e) {
    Object.assign(it, { kind: 'err', err: String(e && e.message ? e.message : e) });
  }
  refresh();
}
// Text results are not shown here: the hub records every one as a chat message, which the live stream delivers.
function resultText(r) {
  if (!r || r.kind === 'text') return '';
  if (r.kind === 'schedules')
    return r.items.length
      ? r.items.map((x) => '⏰ ' + new Date(x.due).toLocaleString() + ' ' + x.text).join('\n')
      : 'No schedules';
  if (r.kind === 'todos')
    return r.items.length ? r.items.map((x) => (x.done ? '☑ ' : '☐ ') + x.text).join('\n') : 'No to-dos';
  return '';
}
// a board button for a text command: same path as typing it
async function sendCmd(text) {
  const tid = sel;
  const r = await post('/api/send', { threadId: tid, text });
  if (!r.ok) return localMsg(tid, 'Send failed: ' + errText(r));
  const t = resultText(r.data && r.data.result);
  if (t) localMsg(tid, t);
}
let sending = false;
async function doSend() {
  if (sending) return;
  const tid = sel;
  const list = chipsFor(tid);
  if (list.some((c) => c.kind === 'busy')) return;
  const typed = ui.ta.value.trim();
  let text = typed;
  const paths = list.filter((c) => c.kind === 'file').map((c) => c.handle);
  for (const c of list.filter((x) => x.kind === 'drop')) {
    const ref = c.ref;
    text += (text ? '\n' : '') + '[file in drop] ' + c.name + ' (' + ref.size + ' bytes, sha256 ' + ref.sha256 + ')';
  }
  if (!text && paths.length) text = 'See the attached file' + (paths.length > 1 ? 's' : '') + '.';
  if (!text) return;
  sending = true;
  ui.send.disabled = true;
  // clear at once, not after the round trip: a slow reply (long text, Discord mirror, pause) must not leave the sent text in the box
  const sent = list.filter((c) => c.kind === 'file' || c.kind === 'drop');
  const cur = chipsFor(tid);
  for (const c of sent) {
    const i = cur.indexOf(c);
    if (i >= 0) cur.splice(i, 1);
  }
  drafts.delete(tid);
  if (sel === tid) {
    ui.ta.value = '';
    stick = true;
    divPin = false;
    ui.msgs.scrollTop = ui.msgs.scrollHeight; // your own message: show the bottom now, the echo keeps it there
  }
  renderChips();
  const restore = () => {
    // not sent: put back the text (unless the user already typed something new) and the attachment chips for a retry
    if (sel === tid ? !ui.ta.value : !drafts.get(tid)) {
      if (sel === tid) ui.ta.value = typed;
      else drafts.set(tid, typed);
    }
    for (const c of sent) if (!cur.includes(c)) cur.push(c);
    renderChips();
  };
  const body = { threadId: tid, text };
  if (paths.length) body.attachments = paths;
  const r = await post('/api/send', body);
  sending = false;
  ui.send.disabled = false;
  if (!r.ok) {
    restore();
    localMsg(tid, 'Send failed: ' + errText(r));
    return;
  }
  if (r.data && r.data.delivered === false) {
    restore(); // the hub's reason arrives as a chat message
    return;
  }
  const t = resultText(r.data && r.data.result);
  if (t) localMsg(tid, t);
}

// ---------- voice ----------
function fmtClock(ms) {
  const s = Math.floor(ms / 1000);
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}
const msOf = (r) => r.acc + (r.paused ? 0 : Date.now() - r.since);
const recMs = () => msOf(rec);
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
let startingRec = false; // a start is in flight (the permission prompt can take a while): ignore further clicks
async function onMic() {
  if (rec) return rec.uploading ? undefined : stopRec();
  if (startingRec) return;
  if (!window.MediaRecorder || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    localMsg(sel, 'Recording is not available in this browser (needs https or localhost).');
    return;
  }
  startingRec = true;
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (e) {
    startingRec = false;
    localMsg(sel, 'Microphone unavailable: ' + (e && e.name ? e.name : e));
    return;
  }
  let ctx, an;
  const r = {
    tid: sel,
    stream,
    mime: MIMES.find((m) => MediaRecorder.isTypeSupported(m)),
    rid: Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
    mr: null, // the recorder of the current segment
    seg: null,
    count: 0, // parts so far: every finished segment is one file, uploaded as it ends
    up: Promise.resolve(), // keep + upload of the parts, in order
    segNo: 0,
    mem: new Map(), // parts the hub has not accepted yet (kept in memory too, in case the device refuses to store them)
    unsent: new Set(),
    warned: false,
    cut: makeCutter(),
    acc: 0,
    since: Date.now(),
    paused: false,
    discard: false,
    uploading: false,
    level: new Array(60).fill(0),
  };
  try {
    ctx = new AudioContext();
    an = ctx.createAnalyser();
    an.fftSize = 256;
    ctx.createMediaStreamSource(stream).connect(an);
    r.ctx = ctx;
    r.an = an;
    startSegment(r);
  } catch (e) {
    stream.getTracks().forEach((t) => t.stop()); // do not leave the microphone open
    if (ctx) ctx.close().catch(() => {});
    startingRec = false;
    localMsg(sel, 'Recording could not start: ' + (e && e.name ? e.name : e));
    return;
  }
  rec = r;
  startingRec = false;
  pingRec(r);
  r.beat = setInterval(() => pingRec(r), 30000);
  r.timer = setInterval(tickRec, 80);
  ui.mic.classList.add('hot');
  renderRec();
}
// One segment = one MediaRecorder run on the shared stream, so every uploaded file is complete and decodable on its own.
function startSegment(r) {
  const mr = new MediaRecorder(r.stream, r.mime ? { mimeType: r.mime } : undefined);
  const seg = { mr, chunks: [], t0: msOf(r), no: r.segNo++, idx: 0, w: Promise.resolve() };
  mr.ondataavailable = (e) => {
    if (!e.data.size) return;
    seg.chunks.push(e.data);
    // Each 5 s chunk goes to the device at once (in order), so a crash loses only the last few seconds of the segment.
    const i = seg.idx++;
    const mime = mr.mimeType || e.data.type || r.mime || 'audio/webm';
    seg.w = seg.w.then(() =>
      putLiveChunk(r.rid, seg.no, i, mime, e.data, r.tid).catch(() => {
        if (!r.warned) {
          r.warned = true;
          localMsg(
            r.tid,
            'This device cannot keep the recording while you speak; it stays in memory until it is sent.',
          );
        }
      }),
    );
  };
  mr.onstop = () => onSegStop(r, seg);
  mr.start(5000);
  r.mr = mr;
  r.seg = seg;
  r.cut.reset();
}
// The new segment starts before the old one stops, so no sound falls in a gap.
function cutSegment(r) {
  const old = r.mr;
  try {
    startSegment(r);
  } catch {
    r.cut.reset(); // keep recording in the current segment; try again after the next silence
    return;
  }
  old.stop();
}
function onSegStop(r, seg) {
  r.up = r.up.then(() => seg.w); // the last live chunk is written before the segment's live chunks are dropped (or the recording is)
  if (!r.discard) {
    const mime = seg.mr.mimeType || (seg.chunks[0] && seg.chunks[0].type) || r.mime || 'audio/webm';
    const blob = new Blob(seg.chunks, { type: mime });
    if (blob.size) {
      const part = { n: r.count++, mime, blob, seg: seg.no }; // numbered here, so an empty segment leaves no hole
      r.mem.set(part.n, part);
      r.up = r.up.then(() => keepAndSend(r, part));
    }
  }
  if (seg === r.seg) endRec(r); // the last segment: Done or Cancel was pressed
}
// Kept on this device first, then sent; the stored copy goes only when the hub answered 2xx for it.
async function keepAndSend(r, part) {
  if (r.discard) return;
  try {
    await putPart(r.rid, r.tid, part.mime, part.n, part.blob, part.seg);
    await dropLive(r.rid, part.seg); // the finished part replaces the segment's live chunks
  } catch {
    if (!r.warned) {
      r.warned = true;
      localMsg(r.tid, 'This device cannot keep the recording while you speak; it stays in memory until it is sent.');
    }
  }
  const err = await uploadPart(r.tid, r.rid, part);
  if (err) {
    r.unsent.add(part.n);
    if (rec === r) renderRec();
  } else {
    r.mem.delete(part.n);
    dropLive(r.rid, part.seg).catch(() => {}); // the hub has it: its live chunks must not be adopted and sent again (best effort; matters when the part could not be stored)
  }
}
// POST with retries (1 s, 3 s, 10 s) while the hub or the network is at fault; '' when the hub accepted it, else the reason.
async function postRetry(url, o = {}) {
  let err = '';
  for (let i = 0; i <= RETRY_MS.length; i++) {
    if (i) await sleepMs(RETRY_MS[i - 1]);
    const res = await api(url, { method: 'POST', ...o });
    if (res.ok) return '';
    err = errText(res);
    if (!retryable(res.status)) break;
  }
  return err;
}
async function uploadPart(tid, rid, p) {
  const err = await postRetry(voiceUrl('part', tid, rid, { n: String(p.n), mime: p.mime }), {
    raw: p.blob,
    type: p.mime,
  });
  if (!err) await dropPart(rid, p.n).catch(() => {});
  return err;
}
async function finishCall(tid, rid, count) {
  const err = await postRetry(voiceUrl('finish', tid, rid, { parts: String(count) }));
  if (!err) await dropRecording(rid).catch(() => {});
  return err;
}
// The hub counts a recording from its start (the row's microphone chip); best effort, a failed ping never touches the recording.
function pingRec(r, kind = 'start') {
  api(voiceUrl(kind, r.tid, r.rid), { method: 'POST' }).catch(() => {});
}
async function endRec(r) {
  clearInterval(r.timer);
  r.stream.getTracks().forEach((t) => t.stop());
  r.ctx.close().catch(() => {});
  ui.mic.classList.remove('hot');
  await r.up;
  let err = '';
  if (r.discard) {
    await dropRecording(r.rid).catch(() => {});
    if (r.count) postRetry(voiceUrl('drop', r.tid, r.rid)).catch(() => {}); // best effort
  } else if (!r.count) err = 'empty recording';
  else if (r.unsent.size) err = r.unsent.size + ' of ' + r.count + ' parts could not be sent';
  else err = await finishCall(r.tid, r.rid, r.count);
  clearInterval(r.beat);
  if (r.discard || err) pingRec(r, 'stop'); // finish ends it on the hub by itself
  if (rec === r) rec = null;
  renderRec();
  if (err && !r.discard) {
    localMsg(r.tid, 'Voice message not sent: ' + err + '. The recording is kept on this device.');
    showRecovery({ rid: r.rid, tid: r.tid, t: Date.now(), count: r.count, parts: [...r.mem.values()] });
  }
}
function tickRec() {
  if (!rec || !rec.ui) return;
  if (!rec.paused) {
    const buf = new Uint8Array(rec.an.fftSize);
    rec.an.getByteTimeDomainData(buf);
    let max = 0;
    for (const v of buf) max = Math.max(max, Math.abs(v - 128));
    rec.level.push(max / 128);
    rec.level.shift();
    rec.ui.bars.forEach((b, i) => (b.style.height = 6 + Math.min(1, rec.level[i] * 3) * 20 + 'px'));
    if (!rec.uploading && rec.cut.step(max / 128, recMs() - rec.seg.t0, Date.now())) cutSegment(rec);
  }
  rec.ui.tm.textContent = fmtClock(recMs());
}
function renderRec() {
  const slot = ui.recSlot;
  slot.replaceChildren();
  if (!rec) return;
  const bar = h('div', 'recbar');
  const ind = h('span', 'ind');
  if (rec.paused) ind.textContent = '⏸';
  else ind.append(h('span', 'rd'));
  const tm = h('span', 'rtm', fmtClock(recMs()));
  const wave = h('div', 'wave' + (rec.paused ? ' p' : ''));
  const bars = rec.level.map(() => h('i'));
  wave.append(...bars);
  bar.append(ind, tm, wave);
  rec.ui = { tm, bars };
  if (rec.unsent.size) bar.append(h('span', 'st', '⚠ ' + rec.unsent.size + ' unsent'));
  if (rec.uploading) {
    bar.append(h('span', 'st', 'uploading…'));
  } else {
    bar.append(
      on(h('button', 'rb', rec.paused ? '▶ Resume' : '⏸ Pause'), 'click', togglePause),
      on(h('button', 'rb c', '✕ Cancel'), 'click', askDiscard),
      on(h('button', 'rb d', '✓ Done'), 'click', stopRec),
    );
  }
  slot.append(bar);
}
function togglePause() {
  if (!rec || rec.uploading) return;
  if (rec.paused) {
    rec.mr.resume();
    rec.since = Date.now();
    rec.paused = false;
    rec.cut.reset();
  } else {
    rec.acc = recMs();
    rec.mr.pause();
    rec.paused = true;
  }
  renderRec();
}
function stopRec() {
  if (!rec || rec.uploading) return;
  if (!rec.paused) rec.acc = recMs();
  rec.uploading = true;
  if (rec.mr.state !== 'inactive') rec.mr.stop();
  renderRec();
}
function askDiscard() {
  if (!rec || rec.uploading) return;
  const wasPaused = rec.paused;
  if (!wasPaused) togglePause();
  const m = $('modal');
  const box = h('div');
  const p = h('p');
  p.append(
    h('b', '', 'Discard this recording?'),
    h('br'),
    h('span', 'mut', fmtClock(rec.acc) + ' recorded. It cannot be recovered.'),
  );
  const r = h('div', 'r');
  const close = () => m.replaceChildren();
  r.append(
    on(h('button', 'btn', 'Keep recording'), 'click', () => {
      close();
      if (rec && !rec.uploading && !wasPaused && rec.paused) togglePause();
    }),
    on(h('button', 'btn dng', 'Discard'), 'click', () => {
      close();
      if (!rec) return;
      rec.discard = true;
      rec.uploading = true;
      renderRec();
      if (rec.mr.state !== 'inactive') rec.mr.stop();
    }),
  );
  box.append(p, r);
  const wrap = h('div', 'modal');
  wrap.append(box);
  m.replaceChildren(wrap);
}
// Upload the missing parts, then finish: '' when the hub has the whole recording, else the reason.
async function sendRecording(k) {
  for (const p of k.parts) {
    const err = await uploadPart(k.tid, k.rid, p);
    if (err) return err;
  }
  return finishCall(k.tid, k.rid, k.count);
}
// Offer the oldest kept recording (a failed upload, a closed tab or a crash); repeats until none is left.
async function recoverRecordings() {
  if (rec || startingRec) return;
  let list;
  try {
    list = await listRecordings();
  } catch {
    return;
  }
  if (list.length) showRecovery(list[0]);
}
// k = { rid, tid, t, count, parts: [{ n, mime, blob }] }: the parts the hub has not accepted yet
function showRecovery(k) {
  const m = $('modal');
  const close = () => m.replaceChildren();
  const next = () => {
    close();
    recoverRecordings();
  };
  const note = h('span', 'mut');
  const bytes = k.parts.reduce((a, p) => a + p.blob.size, 0);
  const p = h('p');
  p.append(
    h('b', '', 'Unsent voice message'),
    h('br'),
    h(
      'span',
      'mut',
      k.parts.length +
        ' of ' +
        k.count +
        ' parts not sent (' +
        fmtMb(bytes) +
        '), recorded ' +
        new Date(k.t).toLocaleString() +
        ', thread ' +
        threadName(k.tid),
    ),
    h('br'),
    note,
  );
  const r = h('div', 'r');
  const send = on(h('button', 'btn', 'Send'), 'click', async () => {
    send.disabled = true;
    note.textContent = 'Sending…';
    const err = await sendRecording(k);
    send.disabled = false;
    if (err) note.textContent = 'Not sent: ' + err + '. The recording is kept.';
    else next();
  });
  r.append(send);
  if (k.parts.length)
    r.append(
      on(h('button', 'btn', 'Save as file'), 'click', () => {
        // one file per part: each is a complete recording of its own
        const stamp = new Date(k.t).toISOString().replace(/[:.]/g, '-');
        k.parts.forEach((q, i) =>
          setTimeout(() => {
            const a = h('a');
            a.href = URL.createObjectURL(q.blob);
            a.download = 'voice-' + stamp + '-part' + String(q.n + 1).padStart(3, '0') + recExt(q.mime);
            a.click();
            setTimeout(() => URL.revokeObjectURL(a.href), 10000);
          }, i * 400),
        );
      }),
    );
  r.append(
    on(h('button', 'btn', 'Later'), 'click', close),
    twoClick(h('button', 'btn dng', 'Discard'), 'Click again to discard for good', async () => {
      await dropRecording(k.rid).catch(() => {});
      postRetry(voiceUrl('drop', k.tid, k.rid)).catch(() => {}); // best effort: the hub frees what it holds
      next();
    }),
  );
  const box = h('div');
  box.append(p, r);
  const wrap = h('div', 'modal');
  wrap.append(box);
  m.replaceChildren(wrap);
}

// ---------- new thread and profile menu ----------
// Find a thread by name (not contents), open or closed; picking a closed one reopens it.
function findThread() {
  const box = $('newt');
  const was = box.dataset.mode;
  box.replaceChildren();
  delete box.dataset.mode;
  if (was === 'find') return;
  box.dataset.mode = 'find';
  const inp = h('input');
  inp.type = 'search';
  inp.placeholder = 'Find a thread by name';
  const list = h('div', 'found');
  const close = () => {
    box.replaceChildren();
    delete box.dataset.mode;
  };
  const pick = async (id, closed) => {
    close();
    if (closed) {
      const r = await post('/api/reopen', { threadId: id });
      if (!r.ok || !r.data.ok) return localMsg('main', 'Reopen failed: ' + (r.ok ? r.data.text : errText(r)));
      openNew = id; // opened as soon as the board state lists it again
      if (state.sessions.some((x) => x.id === id)) openNewThread();
    } else select(id);
  };
  const paint = () => {
    const q = inp.value.trim().toLowerCase();
    const hits = [
      ...state.sessions.map((x) => ({ id: x.id, name: threadName(x.id), closed: false })),
      ...(state.closed || []).map((x) => ({ id: x.id, name: x.name, closed: true })),
    ].filter((x) => !q || x.name.toLowerCase().includes(q));
    list.replaceChildren();
    if (!hits.length) return list.append(h('div', 'none', 'No thread with that name.'));
    for (const x of hits.slice(0, 50)) {
      const r = h('div', 's' + (x.closed ? ' stopped' : ''));
      const body = h('div', 'minw0 sp');
      const n = h('div', 'n', x.name);
      n.title = x.name;
      const m = h('div', 'm');
      if (x.closed) m.append(tag('closed · click to reopen'));
      body.append(n, m);
      r.append(h('span', 'dot ' + (x.closed ? 'stopped' : (session(x.id) || {}).state || 'stopped')), body);
      on(r, 'click', () => pick(x.id, x.closed));
      list.append(r);
    }
  };
  on(inp, 'input', paint);
  on(inp, 'keydown', (e) => {
    if (e.key === 'Escape') close();
    else if (e.key === 'Enter' && !e.isComposing) {
      const first = list.querySelector('.s');
      if (first) first.click();
    }
  });
  box.append(inp, list);
  paint();
  inp.focus();
}

// two clicks: the first only arms the button for 4 seconds, so a stray click does not act
function twoClick(b, armedText, fn) {
  const label = b.textContent;
  let armed = 0;
  return on(b, 'click', (e) => {
    e.stopPropagation();
    if (armed) {
      clearTimeout(armed);
      armed = 0;
      b.textContent = label;
      return fn();
    }
    b.textContent = armedText;
    armed = setTimeout(() => ((armed = 0), (b.textContent = label)), 4000);
  });
}
let openNew = ''; // thread made with "+": opened as soon as the board state lists it
function openNewThread() {
  const id = openNew;
  openNew = '';
  select(id);
  if (ui) ui.ta.focus(); // type straight away
}
function newThread() {
  const box = $('newt');
  const was = box.dataset.mode;
  box.replaceChildren();
  delete box.dataset.mode;
  if (was === 'new') return;
  box.dataset.mode = 'new';
  const inp = h('input');
  inp.type = 'text';
  inp.placeholder = 'Thread title';
  inp.maxLength = 100; // Discord's limit for a thread name
  const go = async () => {
    const title = inp.value.trim();
    if (!title || !state) return;
    box.replaceChildren();
    delete box.dataset.mode;
    // nothing is posted in Main; the new thread opens at once (or with the next state push if it is not listed yet)
    const r = await post('/api/new', { title });
    if (!r.ok || !r.data.ok) return localMsg('main', 'New thread failed: ' + (r.ok ? r.data.text : errText(r)));
    openNew = r.data.threadId;
    if (state.sessions.some((x) => x.id === openNew)) openNewThread();
  };
  on(inp, 'keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) go();
    else if (e.key === 'Escape') {
      box.replaceChildren();
      delete box.dataset.mode;
    }
  });
  box.append(inp, on(h('button', 'btn pri', 'Create'), 'click', go));
  inp.focus();
}
function profileMenu() {
  const menu = $('pmenu');
  if (menu.firstChild) return menu.replaceChildren();
  on(menu, 'click', (e) => e.stopPropagation());
  if (phone()) {
    // the top-bar Schedules/TODOs chips are hidden on a phone: reach them here
    const entry = (label, n, k) => {
      const b = on(h('button', 'pent'), 'click', () => {
        menu.replaceChildren();
        pop = k;
        popHover = false;
        renderTop();
      });
      b.append(h('span', '', label), h('b', '', String(n)));
      return b;
    };
    const bad = prProblem();
    const rf = on(h('button', 'pent' + (bad ? ' bad' : '')), 'click', () => (menu.replaceChildren(), refreshPrs()));
    rf.append(h('span', '', '↻ Refresh pull requests'), h('b', '', ''));
    if (bad) rf.append(h('small', 'why', bad.join(' '))); // a phone has no hover: the explanation is part of the entry
    rf.title = prRefreshTitle();
    menu.append(
      rf,
      entry('⏰ Schedules', state.schedules.filter((x) => x.status === 'open').length, 'sched'),
      entry('☐ TODOs', state.todos.filter((x) => !x.done).length, 'todo'),
    );
  }
  menu.append(h('div', 'mh', 'Chat width'));
  const wr = h('div', 'seg');
  for (const k of Object.keys(WIDTHS)) {
    const b = on(h('button', k === cfg.width ? 'on' : '', k), 'click', () => {
      cfg.width = k;
      saveCfg();
      wr.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
    });
    wr.append(b);
  }
  menu.append(wr, h('div', 'mh', 'Image scale'));
  const ir = h('div', 'seg');
  ir.title =
    'What the image viewer opens at. "Fit" never enlarges a small image; "100%" is one image pixel per screen pixel';
  for (const [k, label] of Object.entries(IMAGE_SCALES)) {
    const b = on(h('button', k === cfg.imageScale ? 'on' : '', label), 'click', () => {
      cfg.imageScale = k;
      saveCfg();
      ir.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
    });
    ir.append(b);
  }
  menu.append(ir, h('div', 'mh', 'Model colours'));
  for (const k of MODELS) {
    const row = h('label', 'crow');
    const inp = h('input');
    inp.type = 'color';
    inp.value = cfg.colors[k];
    on(inp, 'input', () => {
      cfg.colors[k] = inp.value;
      saveCfg();
    });
    const reset = on(h('button', 'lnk', 'reset'), 'click', (e) => {
      e.preventDefault();
      cfg.colors[k] = DEFAULT_COLORS[k];
      inp.value = DEFAULT_COLORS[k];
      saveCfg();
    });
    row.append(paintModel(h('span', '', k), k), inp, reset);
    menu.append(row);
  }
  menu.append(twoClick(h('button', 'btn dng so', 'Sign out'), 'Click again to sign out', signOut));
}
on($('newb'), 'click', newThread);
on($('findb'), 'click', findThread);
on($('unrb'), 'click', () => {
  cfg.unreadOnly = !cfg.unreadOnly;
  saveCfg();
});
on($('me'), 'click', (e) => (e.stopPropagation(), profileMenu()));
on(document, 'click', () => $('pmenu').replaceChildren());
applyCfg();

// ---------- live updates ----------
function parse(e) {
  try {
    return JSON.parse(e.data);
  } catch {
    return null;
  }
}
let dropped = false; // an error since the last open (survives reconnects, including recheck())
function connect() {
  if (es) es.close();
  es = new EventSource('/api/events');
  es.addEventListener('state', (e) => {
    const s = parse(e);
    if (s) setState(s);
  });
  es.addEventListener('chat', (e) => {
    const m = parse(e);
    if (m) onChat(m);
  });
  es.addEventListener('prefs', (e) => {
    const p = parse(e);
    if (p) onPrefs(p);
  });
  es.addEventListener('typing', (e) => {
    const t = parse(e);
    if (!t) return;
    if (t.on) typing.add(t.threadId);
    else typing.delete(t.threadId);
    renderTitle();
  });
  es.onopen = () => {
    if (!dropped) return;
    dropped = false;
    loadState();
    loadChat(sel);
  };
  es.onerror = () => {
    dropped = true;
    // the browser retries by itself unless it gave up (e.g. 401); then re-check the session and reconnect
    if (es.readyState === EventSource.CLOSED) setTimeout(recheck, 3000);
  };
}
async function recheck() {
  const me = await api('/api/me');
  if (me.status === 401) return;
  if (me.ok) connect();
  else setTimeout(recheck, 3000);
}

// ---------- sign-in ----------
let signinTimer = null;
function showSignin() {
  const root = $('signin');
  if (!root.classList.contains('hidden')) return;
  if (es) es.close();
  root.classList.remove('hidden');
  signinPanel('Sign in', 'This board needs approval from the owner on Discord.', true);
}
function signinPanel(title, text, withButton, code, isErr) {
  clearInterval(signinTimer);
  const box = h('div');
  box.append(h('h2', '', title));
  if (code) box.append(h('div', 'code', code));
  box.append(h('p', isErr ? 'err' : '', text));
  if (withButton) box.append(on(h('button', 'btn pri', 'Request sign-in'), 'click', requestSignin));
  $('signin').replaceChildren(box);
}
async function requestSignin() {
  const r = await api('/auth/request', { method: 'POST', json: {}, noAuth: true });
  if (!r.ok || !r.data || !r.data.requestId) {
    const d = r.data || {};
    const wait = d.retryAfterS ? ' Try again in ' + fmtCountdown(d.retryAfterS).join(' ') + '.' : '';
    signinPanel(d.locked ? 'Locked' : 'Sign in', (d.error || 'Request failed.') + wait, !d.locked, null, true);
    return;
  }
  const id = r.data.requestId;
  signinPanel('Pairing code', 'Press the matching code on Discord to approve. Waiting…', false, r.data.pairingCode);
  let busy = false;
  signinTimer = setInterval(async () => {
    if (busy) return;
    busy = true;
    const s = await api('/auth/status?requestId=' + encodeURIComponent(id), { noAuth: true });
    busy = false;
    const st = s.ok && s.data ? s.data.status : 'pending';
    if (st === 'approved') {
      clearInterval(signinTimer);
      $('signin').classList.add('hidden');
      start();
    } else if (st === 'denied') signinPanel('Denied', 'The request was denied.', true, null, true);
    else if (st === 'expired') signinPanel('Expired', 'The request expired.', true, null, true);
    else if (st === 'locked') {
      const w = s.data.retryAfterS ? ' Try again in ' + fmtCountdown(s.data.retryAfterS).join(' ') + '.' : '';
      signinPanel('Locked', 'Too many attempts.' + w, false, null, true);
    }
  }, 2000);
}

// ---------- boot ----------
async function start() {
  buildChat();
  const pr = await api('/api/prefs'); // before any chat renders: the "New" line needs the read markers
  if (pr.ok && pr.data) onPrefs(pr.data);
  await loadState();
  connect();
  loadChat(sel);
  recoverRecordings();
}
(async () => {
  const me = await api('/api/me');
  if (me.status === 401) return showSignin();
  if (!me.ok) {
    $('side').textContent = 'Cannot reach the hub: ' + errText(me);
    return;
  }
  start();
})();

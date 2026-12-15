// Browser board. No build step, no libraries; every piece of server data goes in through textContent.
import { fmtCountdown, fmtAgo, groupSessions, modelLine, newSessionId, orderThreads, stripIcons } from './format.js';
import { parseBlocks } from './markdown.js';
import { DEFAULT_COLORS, MODELS, WIDTHS, modelColor, parseSettings } from './settings.js';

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
  ['ready', 'Ready', 'green'],
  ['pending', 'Pending', 'pend'],
  ['reviewing', 'Reviewing', 'blue'],
  ['editing', 'Editing', 'edit'],
  ['approved', 'Approved', 'appr'],
];

let state = null;
let skew = 0; // server clock minus local clock, so countdowns follow the hub's clock
let sel = 'main';
let pop = '';
let hist = false;
let es = null;
const chats = new Map(); // threadId -> ChatMessage[]
const loading = new Map(); // threadId -> events that arrived during the history fetch
const typing = new Set();
const files = new Map(); // threadId -> composer chips
const drafts = new Map(); // threadId -> composer text
let rec = null;
let localN = 0;
const msgEls = new Map(); // message id -> element (selected thread only)

const now = () => Date.now() + skew;

// ---------- settings (profile menu, kept in localStorage) ----------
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
  if (pendingNew) {
    const id = newSessionId(pendingNew, s.sessions);
    if (id) {
      pendingNew = null;
      select(id);
    }
  }
  if (sel !== 'main' && !s.sessions.some((x) => x.id === sel)) select('main');
  renderTop();
  renderSide();
  renderTitle();
}
async function act(path, json) {
  const r = await post(path, json);
  if (!r.ok) localMsg(sel, 'Action failed: ' + errText(r));
  await loadState();
}
const session = (id) => (state ? state.sessions.find((x) => x.id === id) : undefined);
function threadName(id) {
  if (id === 'main') return 'Main';
  const s = session(id);
  return s ? (s.asking ? '⏳ ' : '') + stripIcons(s.name) : id;
}

// ---------- top bar ----------
function renderTop() {
  if (!state) return;
  const top = $('top');
  const keep = top.querySelector('.pop');
  const scroll = keep ? keep.scrollTop : 0;
  top.replaceChildren();
  for (const [key, label, cls] of PR_GROUPS) {
    const cards = state.prs.filter((c) => c.state === key);
    const chip = h('div', 'chip ' + cls + (pop === key ? ' open' : ''));
    chip.append(h('b', '', String(cards.length)), h('small', '', label));
    if (pop === key) chip.append(prPop(cards));
    on(chip, 'click', (e) => {
      e.stopPropagation();
      togglePop(key);
    });
    top.append(chip);
  }
  const hl = state.health;
  if (hl && (!hl.runner || !hl.discord)) {
    top.append(h('div', 'chip warn', !hl.runner ? 'runner offline' : 'discord offline'));
  }
  top.append(h('div', 'sp'));

  const openSch = state.schedules.filter((x) => x.status === 'open').length;
  const openTd = state.todos.filter((x) => !x.done).length;
  const sg = h('div', 'sg');
  const cs = h('div', 'chip' + (pop === 'sched' ? ' open' : ''));
  cs.append(h('span', '', '⏰'), h('b', '', String(openSch)), h('small', '', 'Schedules'));
  const ct = h('div', 'chip' + (pop === 'todo' ? ' open' : ''));
  ct.append(h('span', '', '☐'), h('b', '', String(openTd)), h('small', '', 'TODOs'));
  on(cs, 'click', (e) => (e.stopPropagation(), togglePop('sched')));
  on(ct, 'click', (e) => (e.stopPropagation(), togglePop('todo')));
  sg.append(cs, ct);
  if (pop === 'sched') sg.append(schedPop());
  else if (pop === 'todo') sg.append(todoPop());
  top.append(sg);

  const q = state.quota;
  if (q) {
    top.append(h('div', 'sep'));
    const use = h('div', 'chip use' + (q.percentLeft < 15 ? ' low' : ''));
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
    const bar = h('div', 'bar');
    const fill = h('i');
    fill.style.width = Math.max(0, Math.min(100, q.percentLeft)) + '%';
    bar.append(fill);
    d.append(h('b', '', q.label || '7-day'), document.createTextNode(line), bar);
    use.append(d);
    top.append(use);
  }
  const np = top.querySelector('.pop');
  if (np) np.scrollTop = scroll;
}
function togglePop(k) {
  pop = pop === k ? '' : k;
  renderTop();
}
on(document, 'click', () => {
  if (pop) {
    pop = '';
    renderTop();
  }
});
on(document, 'keydown', (e) => {
  if (e.key === 'Escape' && pop) {
    pop = '';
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
function prPop(cards) {
  const p = h('div', 'pop');
  on(p, 'click', (e) => e.stopPropagation());
  if (!cards.length) p.append(h('div', 'empty', 'Nothing here'));
  for (const c of cards) {
    const a = h('a', 'pc ' + (c.tone || ''));
    a.href = safeUrl(c.url);
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    const t = h('div', 't');
    t.append(h('b', '', String(c.repo).split('/').pop() + '#' + c.number), h('span', 'tag ' + (c.tone || ''), c.tag));
    a.append(t, h('div', 'm', c.title), h('div', 'm', (c.detail || '') + ' ↗'));
    p.append(a);
  }
  return p;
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
  const ord = orderThreads(state.sessions);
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
function popBody(title, items, row) {
  const p = h('div', 'pop r');
  on(p, 'click', (e) => e.stopPropagation());
  p.append(popHeader(title));
  const groups = groupByThread(items);
  if (!groups.length) p.append(h('div', 'empty', 'Nothing here'));
  groups.forEach(([id, list], i) => {
    p.append(threadHead(id, i === 0));
    for (const it of list) p.append(row(it));
  });
  return p;
}
function schedPop() {
  const items = state.schedules
    .filter((x) => x.status === 'open' || x.status === 'failed' || hist)
    .sort((a, b) => (a.status === 'open' ? 0 : 1) - (b.status === 'open' ? 0 : 1) || a.due - b.due);
  return popBody('Schedules', items, (it) => {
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
  });
}
function todoPop() {
  const items = state.todos.filter((x) => !x.done || hist).sort((a, b) => a.created - b.created);
  return popBody('TODOs', items, (it) => {
    const done = !!it.done;
    const row = h('div', 'sch' + (done ? ' dim' : ''));
    const cb = h('span', 'cb', done ? '☑' : '☐');
    cb.title = done ? 'Mark not done' : 'Mark done';
    on(cb, 'click', () => act('/api/todo/' + it.id + '/done', { done: !done }));
    const tx = h('span', 'tx t1' + (done ? ' strk' : ''), it.text);
    tx.title = it.text;
    row.append(cb, tx);
    return row;
  });
}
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
function renderSide() {
  if (!state) return;
  const side = $('side');
  const frag = document.createDocumentFragment();
  const mainSch = state.schedules.filter((x) => x.threadId === 'main' && x.status === 'open').length;
  const mainTd = state.todos.filter((x) => x.threadId === 'main' && !x.done).length;
  const mr = h('div', 's' + (sel === 'main' ? ' sel' : ''));
  const mb = h('div', 'minw0 sp');
  const mm = h('div', 'm');
  mm.append(tag('⏰ ' + mainSch), tag('☑ ' + mainTd));
  mb.append(h('div', 'n', 'Main'), mm);
  mr.append(h('span', 'hd', '#'), mb);
  on(mr, 'click', () => select('main'));
  frag.append(mr);
  const g = groupSessions(state.sessions);
  for (const [k, label] of [
    ['running', 'Running'],
    ['idle', 'Idle'],
    ['pending', 'Pending'],
    ['stopped', 'Stopped'],
  ]) {
    const list = g[k];
    const gh = h('div', 'gh');
    const l = h('span', '', label);
    l.append(h('b', '', String(list.length)));
    const ag = h('span', 'ag');
    ag.append(
      h('span', '', '⏰ ' + list.reduce((n, s) => n + s.scheduleCount, 0)),
      h('span', '', '☑ ' + list.reduce((n, s) => n + s.todoCount, 0)),
    );
    gh.append(l, ag);
    frag.append(gh);
    for (const s of list) frag.append(sessionRow(s));
  }
  side.replaceChildren(frag);
}
function sessionRow(s) {
  const r = h('div', 's ' + s.state + (sel === s.id ? ' sel' : ''));
  const body = h('div', 'minw0');
  const m = h('div', 'm');
  const ml = paintModel(tag(modelLine(s.model, s.contextPercent)), s.model);
  ml.title = 'Model and context use';
  m.append(ml);
  if (s.scheduleCount) m.append(tag('⏰ ' + s.scheduleCount));
  if (s.todoCount) m.append(tag('☑ ' + s.todoCount));
  if (s.background) m.append(tag('+' + s.background + ' bg', 'b'));
  body.append(h('div', 'n', threadName(s.id)), m);
  r.append(h('span', 'dot ' + s.state), body);
  on(r, 'click', () => select(s.id));
  return r;
}

// ---------- chat pane ----------
let ui = null;
function buildChat() {
  if (ui) return;
  const chat = $('chat');
  const ch = h('div');
  ch.id = 'ch';
  const title = h('h3');
  const typ = h('span', 'typ');
  const stop = on(h('button', 'btn dng', 'Stop'), 'click', () => post('/api/stop', { threadId: sel }));
  const model = h('span', 'typ');
  ch.append(title, model, typ, h('div', 'sp'), stop);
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
  const mic = h('button', 'ib mic', '🎙');
  mic.title = 'Click to record';
  on(mic, 'click', onMic);
  const send = on(h('button', 'btn pri', 'Send'), 'click', doSend);
  box.append(attach, chips, ta, mic, send, fin);
  comp.append(recSlot, box);
  chat.append(ch, msgs, comp);
  ui = { title, model, typ, stop, msgs, recSlot, chips, ta, mic, send };
  renderChips();
}
function renderTitle() {
  if (!ui) return;
  const s = session(sel);
  ui.title.textContent = threadName(sel);
  ui.model.textContent = s ? modelLine(s.model, s.contextPercent) : '';
  ui.model.style.color = (s && modelColor(cfg, s.model)) || '';
  ui.stop.classList.toggle('invis', !(s && s.state === 'running'));
  ui.typ.textContent = typing.has(sel) ? 'typing…' : '';
}
function select(id) {
  if (ui) drafts.set(sel, ui.ta.value);
  sel = id;
  if (ui) ui.ta.value = drafts.get(id) ?? '';
  pop = '';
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
  if (m.threadId === sel) paintMsg(m);
}
function renderMsgs() {
  msgEls.clear();
  ui.msgs.replaceChildren();
  for (const m of chats.get(sel) || []) paintMsg(m, true);
  ui.msgs.scrollTop = ui.msgs.scrollHeight;
}
function paintMsg(m, bulk) {
  const box = ui.msgs;
  const near = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  const el = msgEl(m);
  const old = msgEls.get(m.id);
  if (old && old.isConnected) old.replaceWith(el);
  else box.append(el);
  msgEls.set(m.id, el);
  if (!bulk && near) box.scrollTop = box.scrollHeight;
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
  if (m.role === 'inject') return h('div', 'inj', '⚡ ' + m.text);
  if (m.role === 'system') {
    const a = h('div', 'act');
    md(a, m.text);
    return a;
  }
  if (m.role === 'question') return qCard(m);
  const user = m.role === 'user' || m.role === 'voice';
  const el = h('div', 'msg ' + (user ? 'u' : 'a'));
  const who = (user ? 'you' : 'claude') + ' · ' + when(m) + (m.origin === 'discord' ? ' · discord' : '');
  el.append(h('div', 'w', who));
  const body = h('div', 'body');
  if (m.role === 'voice') {
    body.append(document.createTextNode('🎙 voice message'));
    if (m.pending) body.append(document.createTextNode(' · '), h('span', 'pendtx', 'transcribing…'));
    else if (m.text) body.append(document.createTextNode(' · ' + m.text));
  } else md(body, m.text);
  el.append(body);
  if (m.files && m.files.length) {
    const f = h('div', 'files');
    for (const x of m.files) f.append(h('span', 'att', '📄 ' + x.name));
    el.append(f);
  }
  return el;
}

function qCard(m) {
  const root = h('div', 'q');
  const q = m.question;
  if (!q || !Array.isArray(q.questions)) return h('div', 'act', m.text || '');
  const picks = q.questions.map(() => ({ sel: new Set(), other: '' }));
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
  const body = { threadId: tid, text };
  if (paths.length) body.attachments = paths;
  const r = await post('/api/send', body);
  sending = false;
  ui.send.disabled = false;
  if (!r.ok) {
    localMsg(tid, 'Send failed: ' + errText(r));
    return;
  }
  if (r.data && r.data.delivered === false) {
    // not delivered: keep the text and the attachment chips for a retry (the hub's reason arrives as a chat message)
    return;
  }
  // clear the composer only if it still holds what was sent (the user may have typed more while it was in flight)
  if ((sel === tid ? ui.ta.value : (drafts.get(tid) ?? '')).trim() === typed) {
    drafts.delete(tid);
    if (sel === tid) ui.ta.value = '';
  }
  const sent = list.filter((c) => c.kind === 'file' || c.kind === 'drop');
  const cur = chipsFor(tid);
  for (const c of sent) {
    const i = cur.indexOf(c);
    if (i >= 0) cur.splice(i, 1);
  }
  renderChips();
  const t = resultText(r.data && r.data.result);
  if (t) localMsg(tid, t);
}

// ---------- voice ----------
function fmtClock(ms) {
  const s = Math.floor(ms / 1000);
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}
const recMs = () => rec.acc + (rec.paused ? 0 : Date.now() - rec.since);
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
  let mr, ctx, an;
  try {
    const mime = MIMES.find((m) => MediaRecorder.isTypeSupported(m));
    mr = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    ctx = new AudioContext();
    an = ctx.createAnalyser();
    an.fftSize = 256;
    ctx.createMediaStreamSource(stream).connect(an);
  } catch (e) {
    stream.getTracks().forEach((t) => t.stop()); // do not leave the microphone open
    if (ctx) ctx.close().catch(() => {});
    startingRec = false;
    localMsg(sel, 'Recording could not start: ' + (e && e.name ? e.name : e));
    return;
  }
  const r = {
    tid: sel,
    mr,
    stream,
    ctx,
    an,
    chunks: [],
    acc: 0,
    since: Date.now(),
    paused: false,
    discard: false,
    uploading: false,
    level: new Array(60).fill(0),
  };
  rec = r;
  startingRec = false;
  mr.ondataavailable = (e) => e.data.size && r.chunks.push(e.data);
  mr.onstop = () => onRecStop(r);
  mr.start(1000);
  r.timer = setInterval(tickRec, 80);
  ui.mic.classList.add('hot');
  renderRec();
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
  if (rec.uploading) {
    bar.append(h('span', 'st', 'uploading…'));
  } else {
    bar.append(
      on(h('button', 'rb', rec.paused ? '▶ Resume' : '⏸ Pause'), 'click', togglePause),
      on(h('button', 'rb', '⏹ Stop'), 'click', stopRec),
      on(h('button', 'rb c', '✕ Cancel'), 'click', askDiscard),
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
      if (rec.mr.state !== 'inactive') rec.mr.stop();
    }),
  );
  box.append(p, r);
  const wrap = h('div', 'modal');
  wrap.append(box);
  m.replaceChildren(wrap);
}
async function onRecStop(r) {
  clearInterval(r.timer);
  r.stream.getTracks().forEach((t) => t.stop());
  r.ctx.close().catch(() => {});
  ui.mic.classList.remove('hot');
  let err = '';
  if (!r.discard) {
    const mime = r.mr.mimeType || (r.chunks[0] && r.chunks[0].type) || 'audio/webm';
    const blob = new Blob(r.chunks, { type: mime });
    if (!blob.size) err = 'empty recording';
    else {
      const res = await api('/api/voice?threadId=' + encodeURIComponent(r.tid) + '&mime=' + encodeURIComponent(mime), {
        method: 'POST',
        raw: blob,
        type: mime,
      });
      if (!res.ok) err = errText(res);
    }
  }
  if (rec === r) rec = null;
  renderRec();
  if (err) localMsg(r.tid, 'Voice message failed: ' + err);
}

// ---------- new thread and profile menu ----------
let pendingNew = null; // session ids known when "!new" was sent; the first newcomer gets selected
function newThread() {
  const box = $('newt');
  if (box.firstChild) return box.replaceChildren();
  const inp = h('input');
  inp.type = 'text';
  inp.placeholder = 'Thread title';
  inp.maxLength = 90;
  const go = async () => {
    const title = inp.value.trim();
    if (!title || !state) return;
    box.replaceChildren();
    pendingNew = new Set(state.sessions.map((x) => x.id));
    const r = await post('/api/send', { threadId: 'main', text: '!new ' + title });
    if (!r.ok || (r.data && r.data.delivered === false)) {
      pendingNew = null;
      localMsg('main', 'New thread failed: ' + (r.ok ? 'not delivered' : errText(r)));
    } else setTimeout(() => (pendingNew = null), 30000);
  };
  on(inp, 'keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) go();
    else if (e.key === 'Escape') box.replaceChildren();
  });
  box.append(inp, on(h('button', 'btn pri', 'Create'), 'click', go));
  inp.focus();
}
function profileMenu() {
  const menu = $('pmenu');
  if (menu.firstChild) return menu.replaceChildren();
  on(menu, 'click', (e) => e.stopPropagation());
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
  menu.append(wr, h('div', 'mh', 'Model colours'));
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
  menu.append(on(h('button', 'btn dng so', 'Sign out'), 'click', signOut));
}
on($('newb'), 'click', newThread);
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
  await loadState();
  connect();
  loadChat(sel);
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

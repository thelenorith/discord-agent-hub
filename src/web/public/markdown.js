// Pure markdown parser (no DOM) so node:test can import it. Returns a small node tree; board.js turns it into
// DOM nodes with textContent only, so message text can never become markup.
// Blocks: {t:'p'|'h'|'code'|'ul'|'ol'|'quote'|'hr'|'table'}; inlines: {t:'text'|'b'|'i'|'code'|'a'}.
// shortcut: a CommonMark subset (no reference links, no underscore emphasis, no setext headings); upgrade if messages need more.

const FENCE = /^\s{0,3}(```|~~~)\s*([\w+-]*)/;
const HR = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const HEAD = /^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
const ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const SEP = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
const INLINE =
  /`([^`\n]+)`|\*\*(?=\S)(.+?)(?<=\S)\*\*|\*(?=[^\s*])([^*\n]+?)(?<=[^\s*])\*|\[([^\]\n]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g;

/** Only absolute http(s) URLs; everything else (javascript:, data:, relative) is not a link. */
export function safeHref(u) {
  try {
    const x = new URL(String(u));
    return x.protocol === 'http:' || x.protocol === 'https:' ? x.href : null;
  } catch {
    return null;
  }
}

export function parseInline(src) {
  const out = [];
  const s = String(src);
  let last = 0;
  const text = (v) => v && out.push({ t: 'text', v });
  for (const m of s.matchAll(INLINE)) {
    text(s.slice(last, m.index));
    last = m.index + m[0].length;
    if (m[1] != null) out.push({ t: 'code', v: m[1] });
    else if (m[2] != null) out.push({ t: 'b', c: parseInline(m[2]) });
    else if (m[3] != null) out.push({ t: 'i', c: parseInline(m[3]) });
    else if (m[4] != null) {
      const href = safeHref(m[5]);
      if (href) out.push({ t: 'a', href, c: parseInline(m[4]) });
      else text(m[0]);
    } else {
      const href = safeHref(m[6]);
      if (href) out.push({ t: 'a', href, c: [{ t: 'text', v: m[6] }] });
      else text(m[6]);
    }
  }
  text(s.slice(last));
  return out;
}

function cells(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  return s.split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, '|').trim());
}
const isTableStart = (lines, i) =>
  lines[i].includes('|') && i + 1 < lines.length && lines[i + 1].includes('-') && SEP.test(lines[i + 1]);
const startsBlock = (lines, i) =>
  FENCE.test(lines[i]) ||
  HR.test(lines[i]) ||
  HEAD.test(lines[i]) ||
  /^\s{0,3}>/.test(lines[i]) ||
  ITEM.test(lines[i]) ||
  isTableStart(lines, i);

function parseList(lines, i) {
  const first = ITEM.exec(lines[i]);
  const base = first[1].length;
  const ordered = /\d/.test(first[2]);
  const items = [];
  let cur = null;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      // a blank line keeps the list only if the next line is another item of it
      const nx = lines[i + 1] !== undefined ? ITEM.exec(lines[i + 1]) : null;
      if (nx && nx[1].length >= base) {
        i++;
        continue;
      }
      break;
    }
    const m = ITEM.exec(line);
    if (m && m[1].length < base + 2) {
      if (m[1].length < base) break;
      cur = { text: m[3], sub: [] };
      items.push(cur);
    } else if (m) cur.sub.push(line);
    else if (/^\s{2,}\S/.test(line) && cur) {
      if (cur.sub.length) cur.sub.push(line);
      else cur.text += '\n' + line.trim();
    } else break;
    i++;
  }
  return {
    node: {
      t: ordered ? 'ol' : 'ul',
      items: items.map((it) => ({ c: parseInline(it.text), sub: it.sub.length ? parseBlocks(it.sub.join('\n')) : [] })),
    },
    next: i,
  };
}

export function parseBlocks(src) {
  const lines = String(src).replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    const f = FENCE.exec(line);
    if (f) {
      const body = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(f[1])) body.push(lines[i++]);
      i++; // closing fence (or end of text)
      out.push({ t: 'code', lang: f[2], text: body.join('\n') });
      continue;
    }
    if (HR.test(line)) {
      out.push({ t: 'hr' });
      i++;
      continue;
    }
    const hd = HEAD.exec(line);
    if (hd) {
      out.push({ t: 'h', n: hd[1].length, c: parseInline(hd[2]) });
      i++;
      continue;
    }
    if (/^\s{0,3}>/.test(line)) {
      const q = [];
      while (i < lines.length && /^\s{0,3}>/.test(lines[i])) q.push(lines[i++].replace(/^\s{0,3}> ?/, ''));
      out.push({ t: 'quote', c: parseBlocks(q.join('\n')) });
      continue;
    }
    if (isTableStart(lines, i)) {
      const head = cells(lines[i]);
      const align = cells(lines[i + 1]).map((c) =>
        /^:-*:$/.test(c) ? 'center' : /-:$/.test(c) ? 'right' : /^:/.test(c) ? 'left' : '',
      );
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) rows.push(cells(lines[i++]));
      const fit = (r) => head.map((_, k) => parseInline(r[k] ?? ''));
      out.push({ t: 'table', align, head: fit(head), rows: rows.map(fit) });
      continue;
    }
    if (ITEM.test(line)) {
      const r = parseList(lines, i);
      out.push(r.node);
      i = r.next;
      continue;
    }
    const p = [line];
    i++;
    while (i < lines.length && lines[i].trim() && !startsBlock(lines, i)) p.push(lines[i++]);
    out.push({ t: 'p', c: parseInline(p.join('\n')) });
  }
  return out;
}

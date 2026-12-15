import assert from 'node:assert/strict';
import test from 'node:test';
import { parseBlocks, parseInline, safeHref } from '../src/web/public/markdown.js';

const one = (s: string) => parseBlocks(s)[0]!;

test('paragraphs keep single newlines inside and split on blank lines', () => {
  const b = parseBlocks('a\nb\n\nc');
  assert.equal(b.length, 2);
  assert.deepEqual(b[0], { t: 'p', c: [{ t: 'text', v: 'a\nb' }] });
});

test('headings, rules and fenced code (content is verbatim, unterminated fence runs to the end)', () => {
  assert.deepEqual(one('## Title ##'), { t: 'h', n: 2, c: [{ t: 'text', v: 'Title' }] });
  assert.deepEqual(one('---'), { t: 'hr' });
  assert.deepEqual(one('* * *'), { t: 'hr' });
  assert.deepEqual(one('```js\nlet a = **x**;\n# not heading\n```\nafter'), {
    t: 'code',
    lang: 'js',
    text: 'let a = **x**;\n# not heading',
  });
  assert.equal(parseBlocks('```\nopen\nstill').length, 1);
  assert.deepEqual(one('```\n<script>alert(1)</script>\n```'), {
    t: 'code',
    lang: '',
    text: '<script>alert(1)</script>',
  });
});

test('inline: bold, italic, code, nesting, snake_case and arithmetic stay text', () => {
  assert.deepEqual(parseInline('a **b** *c* `d*e*`'), [
    { t: 'text', v: 'a ' },
    { t: 'b', c: [{ t: 'text', v: 'b' }] },
    { t: 'text', v: ' ' },
    { t: 'i', c: [{ t: 'text', v: 'c' }] },
    { t: 'text', v: ' ' },
    { t: 'code', v: 'd*e*' },
  ]);
  assert.deepEqual(parseInline('**a `b`**'), [
    {
      t: 'b',
      c: [
        { t: 'text', v: 'a ' },
        { t: 'code', v: 'b' },
      ],
    },
  ]);
  assert.deepEqual(parseInline('snake_case_name and 2 * 3 * 4'), [{ t: 'text', v: 'snake_case_name and 2 * 3 * 4' }]);
});

test('links: only http(s); other schemes are shown as text; bare urls become links', () => {
  assert.deepEqual(parseInline('[x](https://a.test/p?q=1)'), [
    { t: 'a', href: 'https://a.test/p?q=1', c: [{ t: 'text', v: 'x' }] },
  ]);
  assert.deepEqual(parseInline('[x](http://a.test)')[0], {
    t: 'a',
    href: 'http://a.test/',
    c: [{ t: 'text', v: 'x' }],
  });
  for (const bad of [
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    'data:text/html,x',
    '//evil.test',
    '/rel',
    'vbscript:x',
  ]) {
    const r = parseInline(`[click](${bad})`);
    assert.ok(
      r.every((n) => n.t !== 'a'),
      bad,
    );
  }
  const bare = parseInline('see https://a.test/x, ok');
  assert.deepEqual(bare[1], { t: 'a', href: 'https://a.test/x', c: [{ t: 'text', v: 'https://a.test/x' }] });
  assert.equal(safeHref('javascript:1'), null);
  assert.equal(safeHref('nonsense'), null);
});

test('html is plain text everywhere', () => {
  const src = '<script>alert(1)</script> <img src=x onerror=alert(1)> **<b>x</b>**';
  const walk = (list: ReturnType<typeof parseInline>): string =>
    list.map((n) => (n.t === 'text' || n.t === 'code' ? n.v : walk(n.c))).join('');
  assert.equal(walk(parseInline(src)), '<script>alert(1)</script> <img src=x onerror=alert(1)> <b>x</b>');
  assert.equal(parseBlocks('<script>x</script>')[0]!.t, 'p');
});

test('lists: unordered, ordered, nested, loose and ended by a paragraph', () => {
  const l = one('- a\n- b\n  - b1\n  - b2\n- c');
  assert.equal(l.t, 'ul');
  if (l.t !== 'ul') return;
  assert.equal(l.items.length, 3);
  const sub = l.items[1]!.sub[0]!;
  assert.equal(sub.t, 'ul');
  if (sub.t === 'ul') assert.equal(sub.items.length, 2);
  const o = one('1. one\n2) two\n\n3. three');
  assert.equal(o.t, 'ol');
  if (o.t === 'ol') assert.equal(o.items.length, 3);
  const b = parseBlocks('- a\ntext after');
  assert.deepEqual(
    b.map((x) => x.t),
    ['ul', 'p'],
  );
  const cont = one('- first\n  more');
  if (cont.t === 'ul') assert.deepEqual(cont.items[0]!.c, [{ t: 'text', v: 'first\nmore' }]);
});

test('blockquote nests blocks', () => {
  const q = one('> # h\n> text\n>\n> - i');
  assert.equal(q.t, 'quote');
  if (q.t === 'quote')
    assert.deepEqual(
      q.c.map((x) => x.t),
      ['h', 'p', 'ul'],
    );
});

test('tables: header, alignment, escaped pipes, short rows padded, ends at a non-table line', () => {
  const b = parseBlocks('| A | B | C |\n|:--|:-:|--:|\n| 1 | `x\\|y` | 3 |\n| only |\nafter');
  assert.equal(b[0]!.t, 'table');
  const t = b[0]!;
  if (t.t !== 'table') return;
  assert.deepEqual(t.align, ['left', 'center', 'right']);
  assert.equal(t.head.length, 3);
  assert.equal(t.rows.length, 2);
  assert.deepEqual(t.rows[0]![1], [{ t: 'code', v: 'x|y' }]);
  assert.deepEqual(t.rows[1]![2], []);
  assert.equal(b[1]!.t, 'p');
  // pipes without a separator row are not a table; no outer pipes also works
  assert.equal(one('a | b\nc | d').t, 'p');
  assert.equal(one('A | B\n--|--\n1 | 2').t, 'table');
});

test('hostile or odd input never throws', () => {
  for (const s of [
    '',
    '\n\n',
    '|',
    '|-|',
    '>',
    '- ',
    '```',
    '[',
    '[](',
    '**',
    '*',
    '`',
    '\\',
    '#',
    '\r\n- a\r\n- b',
    '\u0000',
  ]) {
    parseBlocks(s);
  }
  parseBlocks('*'.repeat(5000));
  parseBlocks('> '.repeat(500) + 'x');
});

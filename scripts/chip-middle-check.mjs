// Middle click on a top-bar PR chip: opens every PR the chip counts in new tabs, no popup; left click still opens the popup; blocked popups show a note.
//   PW_DIR=<dir containing node_modules/playwright-core> node scripts/chip-middle-check.mjs   (throwaway dev hub on port 18465; not in make check)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const { chromium } = createRequire(path.join(process.env.PW_DIR ?? process.cwd(), 'x.js'))('playwright-core');
const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = Number(process.env.PORT ?? '18465');
const { startDev } = await import(pathToFileURL(path.resolve('testkit/dev-main.ts')).href);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-'));
fs.mkdirSync(dir + '/state/out', { recursive: true });
fs.writeFileSync(dir + '/config.json', JSON.stringify({ stateDir: dir + '/state' }));
const tok = 'devtoken-' + crypto.randomBytes(8).toString('hex');
const now = Date.now();
fs.writeFileSync(
  dir + '/state/sessions.json',
  JSON.stringify({ sessions: [{ h: crypto.createHash('sha256').update(tok).digest('hex'), c: now, l: now }] }),
);
const svc = await startDev(['--config-dir', dir, '--port', String(PORT)]);
const N = 8;
const mk = (i, state, extra = {}) => ({
  key: `acme/widgets#${200 + i}`,
  url: `https://github.com/acme/widgets/pull/${200 + i}`,
  repo: 'acme/widgets',
  number: 200 + i,
  title: `PR ${i}`,
  state,
  tag: 'automated-review',
  tone: 'g',
  detail: 'updated 1m',
  updatedAt: now - i * 60_000,
  ...extra,
});
const ready = Array.from({ length: N }, (_, i) => mk(i, 'ready'));
const cards = [
  ...ready,
  mk(50, 'ready', { queued: true }), // hidden by hideQueuedReady: must not open
  mk(60, 'approved', { tag: 'ready to merge' }), // folded into Ready: must open
  mk(70, 'ready', { url: 'javascript:alert(1)' }), // not a PR url: skipped
  mk(80, 'pending'),
];
svc.hub.prFeed = { cards: () => cards };
const want = [...ready.map((c) => c.url), mk(60, 'approved').url];

let bad = 0;
const fail = (m) => (bad++, console.log('FAIL', m));
const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
await ctx.addCookies([{ name: 'hub_session', value: tok, url: `http://127.0.0.1:${PORT}/` }]);
// the opened PR pages are github.com: stop them from loading
await ctx.route('https://github.com/**', (r) => r.fulfill({ status: 200, body: 'x' }));
const page = await ctx.newPage();
await page.goto(`http://127.0.0.1:${PORT}/`);
const readyChip = page.locator('#top .chip:has(small:text("Ready"))');
await readyChip.waitFor();
await page.waitForFunction(() => document.querySelector('#top .chip.g b, #top .chip b')?.textContent !== '');
await page.waitForFunction(
  (n) =>
    [...document.querySelectorAll('#top .chip')].some(
      (c) => c.textContent.includes('Ready') && c.querySelector('b').textContent === String(n),
    ),
  want.length + 1,
); // + the bad-url card: counted by the chip, never opened

const opened = [];
ctx.on('page', (p) => opened.push(p));
await readyChip.hover();
await page.waitForTimeout(500);
const popBefore = await page.locator('#top .pop').count(); // hover opens it
await readyChip.click({ button: 'middle' });
await page.waitForTimeout(1500);
const urls = opened.map((p) => p.url()).sort();
if (JSON.stringify(urls) !== JSON.stringify([...want].sort())) fail(`opened ${urls.length}: ${urls.join(' ')}`);
if ((await page.locator('#top .pop').count()) !== popBefore) fail('middle click toggled the popup');
if (await page.locator('#top .chip.warn', { hasText: 'tabs blocked' }).count()) fail('unexpected blocked note');
console.log('middle click opened', urls.length, 'tabs');
for (const p of opened) await p.close();

// row label: "+N ready" of a thread opens that thread's PRs only and does not select the thread
const A = svc.hub.snapshot().sessions[0].id;
for (const c of ready.slice(0, 3)) c.threadId = A;
svc.hub.todos.add('main', 'poke the feed');
const rl = page.locator('#side [data-rp="ready:' + A + '"]');
await rl.waitFor({ timeout: 40000 });
const selNow = () => page.evaluate(() => document.querySelector('#side .s.sel')?.textContent ?? '');
const selBefore = await selNow();
opened.length = 0;
await rl.click({ button: 'middle' });
await page.waitForTimeout(1500);
const ru = opened.map((p) => p.url()).sort();
if (
  JSON.stringify(ru) !==
  JSON.stringify(
    ready
      .slice(0, 3)
      .map((c) => c.url)
      .sort(),
  )
)
  fail('row label opened ' + ru.join(' '));
if ((await selNow()) !== selBefore) fail('row middle click changed the selected thread');
if (await page.locator('.rowpop').count()) fail('row middle click opened the popup');
console.log('row label opened', ru.length, 'tabs');
for (const p of opened) await p.close();
opened.length = 0;

// middle click INSIDE a popup keeps the browser default: one link opens just that PR, non-link areas open nothing
async function popChecks(pop, label) {
  const mid = async (loc, pos) => {
    opened.length = 0;
    await loc.click({ button: 'middle', ...(pos ? { position: pos } : {}) });
    await page.waitForTimeout(1200);
    const u = opened.map((p) => p.url());
    for (const p of opened) await p.close();
    opened.length = 0;
    return u;
  };
  const card = pop.locator('a.pc').nth(1);
  const href = await card.getAttribute('href');
  const one = await mid(card);
  if (one.length !== 1 || one[0] !== href)
    fail(`${label}: link middle click opened ${one.join(' ') || 'nothing'}, want ${href}`);
  const act = pop.locator('.pact .x').first();
  if (await act.count()) {
    const u = await mid(act);
    if (u.length > 1) fail(`${label}: action button middle click opened ${u.length} tabs`);
  }
  const pad = await mid(pop, { x: 5, y: 5 }); // popup padding / header: no link under it
  if (pad.length) fail(`${label}: popup padding middle click opened ${pad.join(' ')}`);
  const hd = pop.locator('.phd');
  if (await hd.count()) {
    const u = await mid(hd);
    if (u.length) fail(`${label}: popup header middle click opened ${u.join(' ')}`);
  }
  console.log(label, 'popup: middle click opens only the clicked link');
}
await readyChip.hover();
await page.locator('#top .pop').waitFor({ timeout: 3000 });
await popChecks(page.locator('#top .pop'), 'chip');
await page.keyboard.press('Escape');
// the chip itself still opens all, while its popup is open
await readyChip.hover();
await page.locator('#top .pop').waitFor({ timeout: 3000 });
opened.length = 0;
await readyChip.locator(':scope > b').click({ button: 'middle' });
await page.waitForTimeout(1500);
if (opened.length !== want.length)
  fail(`chip count middle click with popup open opened ${opened.length}, want ${want.length}`);
for (const p of opened) await p.close();
opened.length = 0;
await page.keyboard.press('Escape');
// thread row label popup
await rl.click();
await page.locator('.rowpop').waitFor({ timeout: 3000 });
await popChecks(page.locator('.rowpop'), 'row');
await page.keyboard.press('Escape');

await readyChip.click();
await page
  .locator('#top .pop')
  .waitFor({ timeout: 3000 })
  .catch(() => fail('left click did not open the popup'));
if (opened.length) fail('left click opened tabs');
await page.keyboard.press('Escape');

// blocked popups: window.open returns null for all but the first
await page.evaluate(() => {
  const o = window.open.bind(window);
  let n = 0;
  window.open = (...a) => (n++ ? null : o(...a));
});
await readyChip.click({ button: 'middle' });
await page
  .locator('#top .chip.warn', { hasText: `${want.length - 1} of ${want.length} tabs blocked` })
  .waitFor({ timeout: 3000 })
  .catch(() => fail('no blocked note'));
console.log(
  'blocked note:',
  await page
    .locator('#top .chip.warn', { hasText: 'tabs blocked' })
    .textContent()
    .catch(() => '(none)'),
);

await browser.close();
await svc.stop();
console.log(bad ? `${bad} FAILED` : 'chip-middle OK');
process.exit(bad ? 1 : 0);

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { hubGzDir } from '../src/discord/files.ts';
import { DISCORD_FILE_LIMIT, extractFiles } from '../src/service/hub.ts';
import type { RawPr } from '../src/service/prs.ts';
import type { Question } from '../src/service/types.ts';
import { makeHub } from '../testkit/fake-runner.ts';
import type { Harness } from '../testkit/fake-runner.ts';

const say = (h: Harness, threadId: string, text: string) => h.hub.incoming({ threadId, text, origin: 'discord' });
const started = async (t: { after(f: () => unknown): void }, o?: Parameters<typeof makeHub>[0]) => {
  const h = makeHub(o);
  t.after(h.cleanup);
  await h.hub.start();
  return h;
};
const final = async (h: Harness, key: string, text: string) => {
  h.runner.emit({ type: 'assistant.text', key, text, final: true });
  await h.settle();
};
const Q: Question = {
  requestId: 'r1',
  questions: [{ question: 'Which?', header: 'h', multiSelect: false, options: [{ label: 'a', description: '' }] }],
};

test('extractFiles removes marker lines and returns the paths', () => {
  const r = extractFiles('before\n[[file:C:\\a b\\x.png]]\n  [[file: "/tmp/y.txt" ]]\n\n\n\nafter [[file:/not/alone]]');
  assert.deepEqual(r.requested, ['C:\\a b\\x.png', '/tmp/y.txt']);
  assert.equal(r.text, 'before\n\nafter [[file:/not/alone]]');
});

test('session.updated: mirror and board follow; thread status only on change; asking prefix', async (t) => {
  const h = await started(t);
  const id = await h.thread('Topic');
  await say(h, id, 'go');
  await h.settle();
  assert.deepEqual(h.hub.snapshot().sessions[0]!.state, 'running');
  const s = h.runner.sessions.get(id)!;
  const n = h.chat.statuses.length;
  assert.deepEqual(h.chat.statuses.at(-1), { threadId: id, name: 'Topic', asking: false, scheduled: false });
  h.runner.emit({ type: 'session.updated', key: id, session: { ...s, background: 2 } });
  await h.settle();
  assert.equal(h.chat.statuses.length, n, 'unchanged status is skipped');
  assert.equal(h.hub.snapshot().sessions[0]!.background, 2);
  h.runner.emit({ type: 'session.updated', key: id, session: { ...s, question: Q } });
  await h.settle();
  assert.deepEqual(h.chat.statuses.at(-1), { threadId: id, name: 'Topic', asking: true, scheduled: false });
  assert.equal(h.hub.snapshot().sessions[0]!.asking, true);
  // the runner's 'stopped' with a live process is idle on the board; with no process it is stopped
  h.runner.emit({ type: 'session.updated', key: id, session: { ...s, state: 'stopped', live: true, question: null } });
  await h.settle();
  assert.equal(h.hub.snapshot().sessions[0]!.state, 'idle');
  h.runner.emit({ type: 'session.updated', key: id, session: { ...s, state: 'stopped', live: false, question: null } });
  await h.settle();
  assert.equal(h.hub.snapshot().sessions[0]!.state, 'stopped');
  // a schedule puts the ⏰ marker on the Discord title
  await say(h, id, '!in 10m check');
  await h.settle();
  assert.deepEqual(h.chat.statuses.at(-1), { threadId: id, name: 'Topic', asking: false, scheduled: true });
});

test('unknown runner keys are mirrored but never reach chat or the board list', async (t) => {
  const h = await started(t);
  h.runner.emit({
    type: 'session.updated',
    key: 'ghost',
    session: { ...(await h.runner.putSession('ghost', { model: 'sonnet', cwd: '/x' })) },
  });
  await final(h, 'ghost', 'boo');
  h.runner.emit({ type: 'limit.reached', key: 'ghost' });
  await h.settle();
  assert.equal(h.chat.said.length, 0);
  assert.equal(h.chat.statuses.length, 0);
  assert.equal(h.hub.snapshot().sessions.length, 0);
});

test('non-final text goes to the board chat only; the final reply is posted once with a mention', async (t) => {
  const h = await started(t);
  const id = await h.thread();
  await say(h, id, 'go');
  h.runner.emit({ type: 'assistant.text', key: id, text: 'thinking...', final: false });
  await h.settle();
  assert.equal(h.chat.said.length, 0);
  assert.ok(h.hub.history(id).some((m) => m.role === 'assistant' && m.text === 'thinking...'));
  await final(h, id, 'All done.');
  assert.deepEqual(h.chat.said, [{ target: id, text: 'All done.', files: [], mention: true }]);
  assert.equal(h.hub.history(id).filter((m) => m.role === 'assistant' && m.text === 'All done.').length, 1);
  await final(h, id, '[[quiet]]');
  assert.equal(h.chat.said.length, 1, '[[quiet]] posts nothing');
});

test('[[file:]] markers and assistant.file paths of one turn are merged, validated and attached', async (t) => {
  const h = await started(t);
  const id = await h.thread();
  const root = h.settings.sourceRoot;
  const a = path.join(root, 'shot.png');
  const b = path.join(root, 'notes.md');
  fs.writeFileSync(a, 'png');
  fs.writeFileSync(b, 'md');
  fs.writeFileSync(path.join(root, 'secret-token.txt'), 'x');
  h.runner.emit({ type: 'assistant.file', key: id, path: b });
  h.runner.emit({ type: 'assistant.file', key: id, path: a }); // also in the text: attached once
  await final(
    h,
    id,
    `Here.\n[[file:${a}]]\n[[file:${path.join(root, 'secret-token.txt')}]]\n[[file:/etc/passwd.txt]]\n[[file:${path.join(root, 'nope.png')}]]`,
  );
  const m = h.chat.said[0]!;
  assert.deepEqual(m.files!.map((f) => path.basename(f)).sort(), ['notes.md', 'shot.png']);
  assert.match(m.text, /^Here\./);
  assert.match(m.text, /\(not attached: secret-token\.txt: looks like a secret or system file\)/);
  assert.match(m.text, /\(not attached: passwd\.txt: (outside the allowed folders|file not found)\)/);
  assert.match(m.text, /\(not attached: nope\.png: file not found\)/);
  const rec = h.hub.history(id).find((x) => x.role === 'assistant')!;
  assert.deepEqual(rec.files!.map((f) => f.name).sort(), ['notes.md', 'shot.png']);
  // the next turn starts with an empty file list
  await final(h, id, 'again');
  assert.deepEqual(h.chat.said[1]!.files, []);
});

test('a refused Discord upload still delivers the text', async (t) => {
  const h = await started(t);
  const id = await h.thread();
  const f = path.join(h.settings.sourceRoot, 'a.txt');
  fs.writeFileSync(f, 'x');
  h.chat.failSayFiles = new Error('Request entity too large');
  await final(h, id, `done\n[[file:${f}]]`);
  assert.equal(h.chat.said.length, 1);
  assert.match(h.chat.said[0]!.text, /done\n\(files could not be uploaded\)/);
  assert.equal(h.chat.said[0]!.files, undefined);
});

// retries wait on the (fake) clock: keep moving it until the reply settles
const final2 = async (h: Harness, key: string, text: string) => {
  h.runner.emit({ type: 'assistant.text', key, text, final: true });
  let done = false;
  const settled = h.settle().then(() => void (done = true));
  while (!done) {
    await new Promise((r) => setImmediate(r));
    h.clock.advance(5000);
  }
  await settled;
};

test('a failing final post is logged and does not break the next thread', async (t) => {
  const h = await started(t);
  const a = await h.thread('a');
  const b = await h.thread('b');
  h.chat.failSayAll = new Error('boom');
  await final2(h, a, 'lost');
  h.chat.failSayAll = null;
  await final2(h, b, 'kept');
  assert.deepEqual(
    h.chat.said.map((s) => s.target),
    [b],
  );
  assert.ok(h.logs.some((l) => l[0] === 'say final'));
});

test('a final post that fails once is retried and delivered', async (t) => {
  const h = await started(t);
  const a = await h.thread('a');
  h.chat.failSay = new Error('blip');
  await final2(h, a, 'hello');
  assert.deepEqual(
    h.chat.said.map((s) => [s.target, s.text]),
    [[a, 'hello']],
  );
});

test('a final post that failed part-way resumes after the delivered chunks', async (t) => {
  const h = await started(t);
  const a = await h.thread('a');
  h.chat.failSayAfter = 2;
  await final2(h, a, 'long');
  assert.deepEqual(
    h.chat.said.map((s) => [s.text, s.skip]),
    [['long', 2]],
  );
});

test('a final post that keeps failing is re-posted when Discord comes back', async (t) => {
  const h = await started(t);
  const a = await h.thread('a');
  h.chat.failSayAll = new Error('down');
  await final2(h, a, 'later');
  assert.equal(h.chat.said.length, 0);
  h.chat.failSayAll = null;
  h.hub.setDiscordUp(true);
  await h.settle();
  assert.deepEqual(
    h.chat.said.map((s) => [s.target, s.text]),
    [[a, 'later']],
  );
  h.hub.setDiscordUp(false);
  h.hub.setDiscordUp(true);
  await h.settle();
  assert.equal(h.chat.said.length, 1); // not posted twice
});

test('a queued final is discarded when the thread is gone (404)', async (t) => {
  const h = await started(t);
  const a = await h.thread('a');
  h.chat.failSayAll = new Error('down');
  await final2(h, a, 'later');
  h.chat.failSayAll = Object.assign(new Error('Unknown Channel'), { status: 404 });
  h.hub.setDiscordUp(true);
  await h.settle();
  h.chat.failSayAll = null;
  h.hub.setDiscordUp(false);
  h.hub.setDiscordUp(true);
  await h.settle();
  assert.equal(h.chat.said.length, 0);
});

test('a file over the Discord limit goes to the drop and the message says where', async (t) => {
  const calls: unknown[] = [];
  const paths: string[] = [];
  const h = await started(t, {
    settings: { drop: { url: 'https://drop.example', secretFile: 'x' } },
    hub: {
      dropSecret: Buffer.from('k'.repeat(32)),
      deps: {
        dropHealth: async () => true,
        putToDrop: async (o) => {
          calls.push([o.thread, o.folder, o.file.name]);
          paths.push(o.file.path);
          return { path: 'out\\Big thread\\big.log', size: DISCORD_FILE_LIMIT + 10, sha256: 'ab12' };
        },
      },
    },
  });
  const id = await h.thread('Big thread');
  const f = path.join(h.settings.sourceRoot, 'big.log');
  fs.writeFileSync(f, Buffer.alloc(DISCORD_FILE_LIMIT + 10));
  await final(h, id, `log attached\n[[file:${f}]]`);
  assert.deepEqual(calls, [[id, 'Big thread', 'big.log']]);
  // the drop reads a hub-owned copy taken right after a fresh check, never the session's path
  assert.notEqual(paths[0], f);
  assert.ok(paths[0]!.startsWith(hubGzDir(h.settings.stateDir)), paths[0]);
  const m = h.chat.said[0]!;
  assert.deepEqual(m.files, []);
  assert.match(m.text, /\nfile in drop: out\\Big thread\\big.log \(\d+ bytes, sha256 ab12\)$/);
  const rec = h.hub.history(id).find((x) => x.role === 'assistant')!;
  assert.equal(rec.files![0]!.sha256, 'ab12');
});

test('over the limit with no drop: a gzip copy is attached when it fits, a note otherwise', async (t) => {
  const h = await started(t);
  const id = await h.thread();
  const log = path.join(h.settings.sourceRoot, 'big.log');
  fs.writeFileSync(log, Buffer.alloc(DISCORD_FILE_LIMIT + 1)); // zeros compress to almost nothing
  await final(h, id, `[[file:${log}]]`);
  const m = h.chat.said[0]!;
  assert.equal(m.files!.length, 1);
  assert.match(m.files![0]!, /big\.log\.gz$/);
  assert.match(m.text, /big\.log is over 20 MiB: attached compressed/);
  assert.equal(fs.existsSync(m.files![0]!), false, 'temp copy removed after posting');

  const zip = path.join(h.settings.sourceRoot, 'noise.zip');
  fs.writeFileSync(zip, crypto.randomBytes(DISCORD_FILE_LIMIT + 1));
  await final(h, id, `[[file:${zip}]]`);
  assert.deepEqual(h.chat.said[1]!.files, []);
  assert.match(h.chat.said[1]!.text, /\(not attached: noise\.zip: file too large and no drop reachable\)/);
});

test('files that only overflow the 25 MiB message total are not sent to the drop or gzip', async (t) => {
  const puts: string[] = [];
  const h = await started(t, {
    settings: { drop: { url: 'https://drop.example', secretFile: 'x' } },
    hub: {
      dropSecret: Buffer.from('k'.repeat(32)),
      deps: {
        dropHealth: async () => true,
        putToDrop: async (o) => (puts.push(o.file.name), { path: 'x', size: 1, sha256: 'ab' }),
      },
    },
  });
  const id = await h.thread();
  const mk = (n: string): string => {
    const p = path.join(h.settings.sourceRoot, n);
    fs.writeFileSync(p, Buffer.alloc(12 * 1024 * 1024, 1));
    return p;
  };
  await final(h, id, ['a', 'b', 'c'].map((n) => `[[file:${mk(n + '.txt')}]]`).join('\n'));
  const m = h.chat.said[0]!;
  assert.equal(m.files!.length, 2);
  assert.match(m.text, /(not attached: c.txt: the message already holds 25 MiB of files)/);
  assert.doesNotMatch(m.text, /over 20 MiB|file in drop/);
  assert.deepEqual(puts, []);
});

test('a drop that fails falls back to gzip', async (t) => {
  const h = await started(t, {
    settings: { drop: { url: 'https://drop.example', secretFile: 'x' } },
    hub: {
      dropSecret: Buffer.from('k'.repeat(32)),
      deps: {
        putToDrop: async () => {
          throw new Error('drop put failed: 503');
        },
      },
    },
  });
  const id = await h.thread();
  const log = path.join(h.settings.sourceRoot, 'big.log');
  fs.writeFileSync(log, Buffer.alloc(DISCORD_FILE_LIMIT + 1));
  await final(h, id, `[[file:${log}]]`);
  assert.match(h.chat.said[0]!.files![0]!, /\.gz$/);
});

test('file.refused becomes a note without a mention', async (t) => {
  const h = await started(t);
  const id = await h.thread();
  h.runner.emit({ type: 'file.refused', key: id, reason: 'outside the allowed roots' });
  await h.settle();
  assert.deepEqual(h.chat.said, [{ target: id, text: '(file not sent: outside the allowed roots)', mention: false }]);
});

test('questions: shown through the chat port and the board, cleared on answer or withdrawal', async (t) => {
  const h = await started(t);
  const id = await h.thread();
  await say(h, id, 'go');
  h.runner.emit({ type: 'question.asked', key: id, question: Q });
  await h.settle();
  assert.deepEqual(h.chat.asks, [{ threadId: id, q: Q }]);
  assert.equal(h.hub.snapshot().sessions[0]!.asking, true);
  const qm = h.hub.history(id).find((m) => m.role === 'question')!;
  assert.deepEqual([qm.text, qm.question], ['Which?', Q]);
  h.runner.emit({ type: 'question.cleared', key: id, requestId: 'other', answered: false });
  await h.settle();
  assert.equal(h.hub.snapshot().sessions[0]!.asking, true, 'a different request does not clear it');
  h.runner.emit({ type: 'question.cleared', key: id, requestId: 'r1', answered: true });
  await h.settle();
  assert.equal(h.hub.snapshot().sessions[0]!.asking, false);
  assert.equal(h.chat.cancelled.length, 2);
});

test('turn.finished: typing off; error warns with mention; interrupted is silent', async (t) => {
  const h = await started(t);
  const id = await h.thread();
  await say(h, id, 'go');
  h.runner.emit({ type: 'turn.finished', key: id, result: 'success' });
  h.runner.emit({ type: 'turn.finished', key: id, result: 'interrupted' });
  await h.settle();
  assert.deepEqual(
    h.chat.typings.map((x) => x.on),
    [true, false, false],
  );
  assert.equal(h.chat.said.length, 0);
  h.runner.emit({ type: 'turn.finished', key: id, result: 'error' });
  await h.settle();
  assert.equal(h.chat.said.length, 1);
  assert.equal(h.chat.said[0]!.mention, true);
  assert.match(h.chat.said[0]!.text, /^⚠ /);
});

test('limit.reached and session.error notices carry a mention and no raw detail', async (t) => {
  const h = await started(t);
  const id = await h.thread();
  h.runner.emit({ type: 'limit.reached', key: id, resetsAt: '2026-12-12T20:30:00Z' });
  h.runner.emit({ type: 'limit.reached', key: id });
  h.runner.emit({ type: 'session.error', key: id, code: 'resume_failed', logRef: '4711\nsecret stderr' });
  await h.settle();
  const [a, b, c] = h.chat.said;
  assert.equal(a!.text, '⚠ usage limit reached, resets Sat 2026-12-12 3:30 PM ET');
  assert.equal(b!.text, '⚠ usage limit reached, resets unknown');
  assert.equal(c!.text, '⚠ session error: resume_failed (log 4711?secret stderr)');
  assert.ok(h.chat.said.every((s) => s.mention === true));
});

test('PR urls in a final reply register the authoring thread; review threads do not', async (t) => {
  const approved: RawPr = {
    repo: 'o/r',
    number: 5,
    author: 'agent',
    url: 'https://github.com/o/r/pull/5',
    headSha: 'abc',
  } as RawPr;
  const feed = { cards: () => [], lastError: null, announced: () => ['o/r#5@abc'], poll: async () => {} };
  const h = await started(t, {
    hub: {
      prFeed: feed as never,
      deps: { checkout: async () => ({ ok: true, path: '/co', sha: 'a'.repeat(40), base: 'main' }) },
    },
  });
  const id = await h.thread('author');
  await final(h, id, 'Opened https://github.com/o/r/pull/5 for you');
  await final(h, id, 'unrelated https://github.com/x/y/pull/9');
  const rv = await h.hub.incoming({
    threadId: 'main',
    text: '!review https://github.com/o/r/pull/6',
    origin: 'discord',
  });
  const rid = /<#(\d+)>/.exec((rv as { text: string }).text)![1]!;
  await final(h, rid, 'review of https://github.com/o/r/pull/6 done');

  h.hub.onApprovedGreen(approved);
  await h.settle();
  const merge = h.runner.sent.filter((s) => s.key === id).at(-1)!;
  assert.equal(
    merge.text,
    'PR https://github.com/o/r/pull/5 is approved and all required checks are green: merge it with a rebase merge.',
  );
  assert.match(h.chat.texts(id).at(-1)!, /asked this session to merge it/);
  assert.equal(h.chat.said.at(-1)!.mention, undefined);

  // a PR no thread authored, or one only a review thread talked about: Main is told, with a mention
  h.hub.onApprovedGreen({ ...approved, number: 6, url: 'https://github.com/o/r/pull/6' });
  h.hub.onApprovedGreen({ ...approved, number: 99, url: 'https://github.com/o/r/pull/99' });
  await h.settle();
  const mains = h.chat.said.filter((s) => s.target === 'main');
  assert.equal(mains.length, 2);
  assert.ok(mains.every((m) => m.mention === true && /Merge it yourself/.test(m.text)));
});

test('approved-and-green starts a stopped authoring session', async (t) => {
  const h = await started(t);
  const id = await h.thread('author');
  await say(h, id, 'go');
  await final(h, id, 'PR https://github.com/o/r/pull/5');
  await h.runner.stop(id);
  await h.settle();
  const k = h.hub.snapshot().sessions[0]!.lastUserMessageAt;
  h.clock.advance(1000);
  h.hub.onApprovedGreen({
    repo: 'o/r',
    number: 5,
    author: 'agent',
    url: 'https://github.com/o/r/pull/5',
    headSha: 'x',
  } as RawPr);
  await h.settle();
  assert.equal(h.runner.sessions.get(id)!.state, 'running');
  assert.match(h.runner.sent.at(-1)!.text, /merge it with a rebase merge/);
  assert.equal(h.hub.snapshot().sessions[0]!.lastUserMessageAt, k);
});

test('the PR feed is polled at start and every minute; announced keys are kept', async (t) => {
  let polls = 0;
  const feed = { cards: () => [], lastError: null, announced: () => ['o/r#5@abc'], poll: async () => void polls++ };
  const h = await started(t, { hub: { prFeed: feed as never } });
  await h.settle();
  assert.equal(polls, 1);
  h.clock.advance(60_000);
  await h.settle();
  assert.equal(polls, 2);
  h.hub.onApprovedGreen({ repo: 'o/r', number: 5, author: 'agent', url: 'u', headSha: 'abc' } as RawPr);
  await h.hub.stop();
  const saved = JSON.parse(fs.readFileSync(path.join(h.settings.stateDir, 'hub.json'), 'utf8'));
  assert.deepEqual(saved.announcedPrs, ['o/r#5@abc']);
});

test('stream: reconnects with the last seq after the stream ends; 410 relists and follows live', async (t) => {
  const h = await started(t);
  const id = await h.thread();
  await say(h, id, 'go');
  await h.settle();
  const seq = h.runner.seq;
  assert.ok(seq > 0);
  assert.equal(h.runner.streams, 1);
  h.runner.closeStream();
  await h.settle();
  assert.equal(h.hub.snapshot().health.runner, true);
  h.clock.advance(1000);
  await h.settle();
  assert.equal(h.runner.streams, 2);
  assert.equal(h.runner.connectedSince, seq);
  // events emitted while disconnected are replayed
  h.runner.closeStream();
  await h.settle();
  h.runner.emit({ type: 'assistant.text', key: id, text: 'while away', final: true });
  h.clock.advance(2000);
  await h.settle();
  assert.equal(h.chat.said.at(-1)!.text, 'while away');

  // a replay buffer that no longer reaches back: relist, then live only
  h.runner.sessions.get(id)!.background = 7;
  h.runner.failNext('events', 410);
  h.runner.closeStream();
  await h.settle();
  h.clock.advance(1000);
  await h.settle();
  const streams = h.runner.streams;
  assert.equal(h.runner.connectedSince, undefined);
  assert.equal(h.hub.snapshot().sessions[0]!.background, 7, 'mirror re-read from listSessions');
  assert.ok(streams >= 3);
});

test('stream errors back off (doubling) and retry; the runner shows as down meanwhile', async (t) => {
  const h = await started(t);
  const n = h.runner.streams;
  h.runner.failNext('events', 500);
  h.runner.failNext('events', 500);
  h.runner.closeStream();
  await h.settle();
  h.clock.advance(1000); // reconnect attempt 1 fails, next wait is 2 s
  await h.settle();
  assert.equal(h.hub.snapshot().health.runner, false);
  h.clock.advance(1999);
  await h.settle();
  assert.equal(h.runner.streams, n, 'still waiting');
  h.clock.advance(1); // attempt 2 fails, next wait is 4 s
  await h.settle();
  h.clock.advance(3999);
  await h.settle();
  assert.equal(h.runner.streams, n);
  h.clock.advance(1);
  await h.settle();
  assert.equal(h.runner.streams, n + 1);
  assert.equal(h.hub.snapshot().health.runner, true);
  assert.ok(h.logs.some((l) => l[0] === 'events stream'));
});

test('schedules: session items say the line, then reach the session; reminders mention', async (t) => {
  const h = await started(t);
  h.hub.setDiscordUp(true);
  const id = await h.thread();
  await say(h, id, '!in 1m check the build');
  await say(h, id, '!remind 2m stand up');
  await say(h, 'main', '!remind 3m main reminder');
  h.clock.advance(61_000);
  await h.settle();
  assert.deepEqual(h.chat.said[0], { target: id, text: '⏰ #1: check the build' });
  assert.deepEqual(h.runner.sent.at(-1), { key: id, text: 'check the build' });
  h.clock.advance(60_000);
  await h.settle();
  assert.deepEqual(h.chat.said[1], { target: id, text: '⏰ stand up', mention: true });
  h.clock.advance(60_000);
  await h.settle();
  assert.deepEqual(h.chat.said[2], { target: 'main', text: '⏰ main reminder', mention: true });
  assert.equal(h.hub.snapshot().schedules.filter((s) => s.status === 'fired').length, 3);
  assert.equal(h.runner.sent.length, 1, 'reminders never reach the session');
});

test('schedules: an item overdue at start fires late', async (t) => {
  const dir = fs.mkdtempSync(path.join((await import('node:os')).tmpdir(), 'hub-late-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const first = makeHub({ dir });
  const id = await first.thread();
  await say(first, id, '!remind 5m overdue');
  await first.hub.stop();
  const h = makeHub({ dir });
  t.after(h.cleanup);
  h.clock.t += 20 * 60_000;
  await h.hub.start();
  h.hub.setDiscordUp(true);
  h.clock.advance(0);
  await h.settle();
  assert.deepEqual(h.chat.said[0], { target: id, text: '⏰ (late) overdue', mention: true });
});

test('schedules: a deleted thread drops the item; failures retry, then give up with a mention', async (t) => {
  const h = await started(t);
  h.hub.setDiscordUp(true);
  const id = await h.thread();
  await say(h, id, '!remind 1m gone');
  h.chat.failSay = Object.assign(new Error('Unknown Channel'), { status: 404 });
  h.clock.advance(61_000);
  await h.settle();
  assert.equal(h.hub.snapshot().schedules.length, 0, 'dropped, not retried');
  assert.equal(h.chat.said.length, 0);

  await say(h, id, '!remind 1m flaky');
  const orig = h.chat.say.bind(h.chat);
  let n = 0;
  h.chat.say = async (target, msg) => {
    if (++n <= 3) throw new Error('network');
    return orig(target, msg);
  };
  h.clock.advance(61_000);
  await h.settle();
  assert.equal(h.hub.snapshot().schedules[0]!.status, 'open', 'retry pending');
  h.clock.advance(30_000);
  await h.settle();
  h.clock.advance(60_000);
  await h.settle();
  assert.equal(h.hub.snapshot().schedules[0]!.status, 'failed', 'kept visible, not deleted');
  assert.ok(h.logs.some((l) => l[0] === 'scheduled delivery failed' && l[1] === 2 && /network/.test(String(l[2]))));
  assert.deepEqual(h.chat.said.at(-1), { target: id, text: '⚠ could not deliver scheduled #2 (flaky)', mention: true });
  const list = await say(h, id, '!schedules');
  assert.ok(list.kind === 'schedules' && list.items.length === 1);
  assert.equal(h.hub.restoreSchedule(2), true, 'retry');
  h.clock.advance(1000);
  await h.settle();
  assert.equal(h.hub.snapshot().schedules[0]!.status, 'fired');
});

test('schedules: a reminder waits while Discord is down without spending retries', async (t) => {
  const h = await started(t);
  h.hub.setDiscordUp(true);
  const id = await h.thread();
  await say(h, id, '!remind 1m call');
  h.hub.setDiscordUp(false);
  for (let i = 0; i < 6; i++) {
    h.clock.advance(61_000);
    await h.settle();
  }
  const it = h.hub.snapshot().schedules[0]!;
  assert.equal(it.status, 'open');
  assert.equal(it.tries ?? 0, 0);
  h.hub.setDiscordUp(true);
  h.clock.advance(31_000);
  await h.settle();
  assert.equal(h.hub.snapshot().schedules[0]!.status, 'fired');
});

const bootFile = (h: Harness) => path.join(h.settings.sourceRoot, '_claude', 'templates', 'SESSION-BOOT.md');

test('rules: live sessions get the changed lines (after the change held for two checks), stopped ones with their next message', async (t) => {
  const h = await started(t);
  const live = await h.thread('live');
  const idle = await h.thread('idle');
  await say(h, live, 'go');
  await say(h, idle, 'go');
  await h.runner.stop(idle);
  await h.settle();
  const k = h.hub.snapshot().sessions.map((s) => s.lastUserMessageAt);
  const sentBefore = h.runner.sent.length;
  fs.writeFileSync(bootFile(h), 'BOOT RULE ONE: be brief.\nNEW RULE TWO: always test.');
  assert.equal(await h.hub.checkRules(), 0, 'first sight of a change only arms it');
  assert.equal(await h.hub.checkRules(), 1);
  assert.equal(await h.hub.checkRules(), 0, 'delivered once');
  const bundle = h.runner.sent.slice(sentBefore);
  assert.equal(bundle.length, 1);
  assert.equal(bundle[0]!.key, live);
  assert.match(bundle[0]!.text, /Hub notice: the global rules changed/);
  assert.match(bundle[0]!.text, /\+ NEW RULE TWO: always test\./);
  assert.match(bundle[0]!.text, /Do NOT stop or abandon what you are doing/);
  const inj = h.hub.history(live).find((m) => m.role === 'inject')!;
  assert.match(inj.text, /^Rules updated: .*NEW RULE TWO/s);
  assert.deepEqual(h.chat.texts(live).at(-1), '📜 Global rules changed (sent to the session).');
  assert.equal(h.chat.texts(idle).length, 0);
  assert.deepEqual(
    h.hub.snapshot().sessions.map((s) => s.lastUserMessageAt),
    k,
    'sort key untouched',
  );

  await say(h, idle, 'wake up');
  const m = h.runner.sent.at(-1)!;
  assert.equal(m.key, idle);
  assert.match(m.text, /^\[Hub notice[\s\S]*\+ NEW RULE TWO[\s\S]*\]\nwake up$/);
  assert.match(m.text, /start your reply with one line "Rules updated/);
  assert.match(h.chat.texts(idle).at(-1)!, /Global rules changed while this session was stopped/);
  await say(h, idle, 'again');
  assert.equal(h.runner.sent.at(-1)!.text, 'again', 'only once');
  assert.equal(h.chat.texts(idle).length, 1);
});

test('rules: a thread with no stored fingerprint gets the full rules; the acknowledgement does not ping', async (t) => {
  const h = await started(t);
  const id = await h.thread();
  await say(h, id, 'go');
  (h.hub as unknown as { store: { state: { threads: Record<string, { rulesHash?: string }> } } }).store.state.threads[
    id
  ]!.rulesHash = undefined;
  assert.equal(await h.hub.checkRules(true), 1);
  assert.match(h.runner.sent.at(-1)!.text, /SESSION-BOOT\.md \(complete\)\nBOOT RULE ONE/);
  await final(h, id, 'Rules updated: nothing changes for me.');
  assert.equal(h.chat.said.at(-1)!.mention, false);
  h.runner.emit({ type: 'turn.finished', key: id, result: 'success' });
  await final(h, id, 'Rules updated: later reply');
  assert.equal(h.chat.said.at(-1)!.mention, true, 'only the acknowledgement turn is quiet');
});

test('rules: a failing send for one thread does not stop delivery to the others', async (t) => {
  const h = await started(t);
  const a = await h.thread('a');
  const b = await h.thread('b');
  await say(h, a, 'go');
  await say(h, b, 'go');
  fs.writeFileSync(bootFile(h), 'changed rule');
  h.runner.failNext('send', 500);
  assert.equal(await h.hub.checkRules(true), 2);
  assert.equal(h.runner.sent.filter((s) => /Hub notice/.test(s.text)).length, 1);
  assert.ok(h.logs.some((l) => l[0] === 'rules delivery'));
});

test('rules are checked every 30 seconds by the timer', async (t) => {
  const h = await started(t);
  const id = await h.thread();
  await say(h, id, 'go');
  fs.writeFileSync(bootFile(h), 'timer rule');
  h.clock.advance(30_000); // arms
  await h.settle();
  h.clock.advance(30_000); // delivers
  await h.settle();
  assert.ok(h.runner.sent.some((s) => /timer rule/.test(s.text)));
});

test('runner health turns up only once the event stream has opened, and down when it fails', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  h.runner.failNext('health', 500);
  let open: (() => void) | undefined;
  h.runner.events = (_s, _e, signal, onOpen) => {
    open = onOpen;
    return new Promise<void>((r) => signal.addEventListener('abort', () => r()));
  };
  await h.hub.start();
  await h.settle();
  assert.equal(h.hub.snapshot().health.runner, false);
  open!();
  assert.equal(h.hub.snapshot().health.runner, true);
});

test('runner health stays down when the event stream never opens', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  h.runner.failNext('health', 500);
  h.runner.events = () => Promise.reject(new Error('refused'));
  await h.hub.start();
  await h.settle();
  assert.equal(h.hub.snapshot().health.runner, false);
});

test('a refused upload keeps the whole text for the adapter to chunk', async (t) => {
  const h = await started(t);
  const id = await h.thread();
  const f = path.join(h.settings.sourceRoot, 'b.txt');
  fs.writeFileSync(f, 'x');
  h.chat.failSayFiles = new Error('Request entity too large');
  const long = 'y'.repeat(3000);
  await final(h, id, `${long}\n[[file:${f}]]`);
  assert.ok(h.chat.said[0]!.text.startsWith(long));
  assert.match(h.chat.said[0]!.text, /\(files could not be uploaded\)$/);
});

test('a failed thread-status update is retried on the next sync', async (t) => {
  const h = await started(t);
  const id = await h.thread('Topic');
  h.chat.failStatus = new Error('rate limited');
  await say(h, id, 'go');
  await h.settle();
  const s = h.runner.sessions.get(id)!;
  h.runner.emit({ type: 'session.updated', key: id, session: { ...s, background: 1 } });
  await h.settle();
  assert.deepEqual(h.chat.statuses.at(-1), { threadId: id, name: 'Topic', asking: false, scheduled: false });
});

test('snapshot: contextPercent follows the runner mirror, null until reported', async (t) => {
  const h = await started(t);
  const id = await h.thread('Ctx');
  await say(h, id, 'go');
  await h.settle();
  const s = h.runner.sessions.get(id)!;
  assert.equal(h.hub.snapshot().sessions[0]!.contextPercent, s.contextPercent ?? null);
  h.runner.emit({ type: 'session.updated', key: id, session: { ...s, contextPercent: 42 } });
  await h.settle();
  assert.equal(h.hub.snapshot().sessions[0]!.contextPercent, 42);
});

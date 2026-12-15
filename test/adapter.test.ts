import { recordingLogger } from '../testkit/recording-logger.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { DiscordAdapter } from '../src/discord/adapter.ts';
import type { Clock, DClient } from '../src/discord/adapter.ts';
import type { AuthPort, CommandResult, HubApi, Incoming, Question, ScheduleItem } from '../src/service/types.ts';
import { FakeDiscord, FakeMessage } from '../testkit/fake-discord.ts';
import type { FakeChannel } from '../testkit/fake-discord.ts';

class FakeClock implements Clock {
  t = 0;
  intervals = new Map<number, () => void>();
  timeouts = new Map<number, () => void>();
  n = 0;
  now = (): number => this.t;
  setInterval = (fn: () => void): unknown => (this.intervals.set(++this.n, fn), this.n);
  clearInterval = (h: unknown): void => void this.intervals.delete(h as number);
  setTimeout = (fn: () => void): unknown => (this.timeouts.set(++this.n, fn), this.n);
  clearTimeout = (h: unknown): void => void this.timeouts.delete(h as number);
  tickIntervals(): void {
    for (const f of [...this.intervals.values()]) f();
  }
  fireTimeouts(): void {
    const all = [...this.timeouts.values()];
    this.timeouts.clear();
    for (const f of all) f();
  }
}

class FakeHub {
  up: boolean[] = [];
  setDiscordUp(up: boolean): void {
    this.up.push(up);
  }
  got: Incoming[] = [];
  answers: { threadId: string; requestId: string; answers: Record<string, string> }[] = [];
  cancelled: number[] = [];
  done: [number, boolean][] = [];
  reply: (i: Incoming) => CommandResult = () => ({ kind: 'none' });
  answerOk = true;
  async incoming(i: Incoming): Promise<CommandResult> {
    this.got.push(i);
    return this.reply(i);
  }
  async answer(threadId: string, requestId: string, answers: Record<string, string>): Promise<boolean> {
    this.answers.push({ threadId, requestId, answers });
    return this.answerOk;
  }
  cancelSchedule(id: number): boolean {
    this.cancelled.push(id);
    return true;
  }
  setTodoDone(id: number, done: boolean): boolean {
    this.done.push([id, done]);
    return true;
  }
}

class FakeAuth {
  resolved: unknown[] = [];
  async resolve(id: string, c: unknown): Promise<void> {
    this.resolved.push([id, c]);
  }
  ownerRecover(): void {}
  signOutAll(): number {
    return 0;
  }
}

const Q1 = (multi = false): Question => ({
  requestId: 'R1',
  questions: [
    {
      question: 'Which?',
      header: 'h',
      multiSelect: multi,
      options: [
        { label: 'Alpha', description: 'first' },
        { label: 'Beta', description: '' },
        { label: 'Gamma', description: '' },
      ],
    },
  ],
});

describe('DiscordAdapter', () => {
  let tmp: string;
  let d: FakeDiscord;
  let hub: FakeHub;
  let auth: FakeAuth;
  let clock: FakeClock;
  let a: DiscordAdapter;
  let th: FakeChannel;
  let logs: unknown[][];
  let downloads: { url: string; dest: string; max?: number }[];
  let transcribed: string[];
  let transcribeResult: () => Promise<string>;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-'));
    d = new FakeDiscord();
    hub = new FakeHub();
    auth = new FakeAuth();
    clock = new FakeClock();
    logs = [];
    downloads = [];
    transcribed = [];
    transcribeResult = async () => 'hello world';
    a = new DiscordAdapter({
      client: d as unknown as DClient,
      config: {
        mainChannelId: d.main.id,
        userId: 'U1',
        transcribeCommand: ['t', '{file}'],
        guildId: 'G1',
        fileRoots: [tmp],
        deny: [],
        quarantineRoot: path.join(tmp, 'q'),
      },
      deps: {
        clock,
        log: recordingLogger(logs),
        download: async (url, dest, o) => {
          downloads.push({ url, dest, max: o?.max });
          fs.writeFileSync(dest, 'data');
        },
        transcribe: async (file) => {
          transcribed.push(file);
          assert.ok(fs.existsSync(file));
          return transcribeResult();
        },
      },
    });
    a.attach(hub as unknown as HubApi, auth as unknown as AuthPort);
    th = d.makeThread('work');
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  describe('incoming', () => {
    it('hands thread text to the hub and says nothing else', async () => {
      d.say(th, '  hi there ');
      await a.idle();
      assert.deepEqual(hub.got, [{ threadId: th.id, text: 'hi there', origin: 'discord', threadName: th.name }]);
      assert.deepEqual(th.sent, []);
      assert.equal(th.typing, 1); // typing while handling, no reaction or chatter
    });

    it('typing interval runs while a message is processed and stops after', async () => {
      d.say(th, 'x');
      await a.idle();
      assert.equal(clock.intervals.size, 0);
    });

    it('ignores bots, other users, system messages, other channels and other guilds', async () => {
      const other = d.makeThread('o', 'someone-elses-channel');
      d.say(th, 'a', { from: { id: 'U2' } });
      d.say(th, 'b', { from: { id: 'U1', bot: true } });
      d.say(th, 'c', { system: true });
      d.say(th, 'c2', { type: 4 }); // channel name change
      d.say(other, 'd');
      d.say(th, 'e');
      const g = new FakeMessage(th, { content: 'f', author: { id: 'U1' } });
      g.guildId = 'OTHER';
      d.emit('messageCreate', g);
      await a.idle();
      assert.deepEqual(
        hub.got.map((i) => i.text),
        ['e'],
      );
      assert.deepEqual(th.sent, []);
    });

    it('dedupes a replayed message id', async () => {
      const m = d.say(th, 'once');
      d.emit('messageCreate', m);
      await a.idle();
      assert.equal(hub.got.length, 1);
    });

    it('main channel: commands go to the hub as main, plain text gets the hint', async () => {
      d.say(d.main, '!sessions');
      d.say(d.main, 'just chatting');
      await a.idle();
      assert.deepEqual(hub.got, [{ threadId: 'main', text: '!sessions', origin: 'discord' }]);
      assert.equal(d.main.sent.length, 1);
      assert.match(d.main.texts[0]!, /!new/);
    });

    it('renders text results and nothing for none', async () => {
      hub.reply = (i) => (i.text === '!help' ? { kind: 'text', text: 'the help' } : { kind: 'none' });
      d.say(th, '!help');
      d.say(th, '!stop');
      await a.idle();
      assert.deepEqual(th.texts, ['the help']);
    });

    it('a hub failure is reported in the thread', async () => {
      hub.incoming = async () => {
        throw new Error('boom');
      };
      d.say(th, 'x');
      await a.idle();
      assert.match(th.texts[0]!, /could not process that: boom/);
      const l = logs.find((x) => x[0] === 'process');
      assert.match(String(l?.[2]), /Error: boom\n\s+at /, 'the log keeps the stack');
      assert.doesNotMatch(th.texts[0]!, /\n\s+at /, 'the reply stays short');
    });

    it('messages in one thread are handled in order', async () => {
      const order: string[] = [];
      hub.incoming = async (i) => {
        order.push('start ' + i.text);
        await new Promise((r) => setTimeout(r, i.text === 'one' ? 20 : 0));
        order.push('end ' + i.text);
        return { kind: 'none' };
      };
      d.say(th, 'one');
      d.say(th, 'two');
      await a.idle();
      assert.deepEqual(order, ['start one', 'end one', 'start two', 'end two']);
    });
  });

  describe('voice and attachments', () => {
    it('transcribes voice and delivers the transcript, deleting the audio', async () => {
      d.say(th, '', {
        attachments: [{ name: 'voice-message.ogg', url: 'https://cdn/x.ogg', contentType: 'audio/ogg', size: 1000 }],
      });
      await a.idle();
      assert.equal(hub.got[0]!.text, '[voice message transcript] hello world');
      assert.equal(downloads[0]!.max, 25 * 1024 * 1024);
      assert.equal(fs.existsSync(transcribed[0]!), false);
      assert.deepEqual(th.sent, []);
    });

    it('keeps typed text next to the transcript', async () => {
      d.say(th, 'see this', { attachments: [{ name: 'a.ogg', url: 'u', contentType: 'audio/ogg', size: 10 }] });
      await a.idle();
      assert.equal(hub.got[0]!.text, 'see this\n[voice message transcript] hello world');
    });

    it('reports a transcription failure in the thread and delivers nothing', async () => {
      transcribeResult = async () => {
        throw new Error('transcript is empty');
      };
      d.say(th, '', { attachments: [{ name: 'a.ogg', url: 'u', contentType: 'audio/ogg', size: 10 }] });
      await a.idle();
      assert.deepEqual(hub.got, []);
      assert.match(th.texts[0]!, /Could not transcribe a\.ogg: transcript is empty/);
    });

    it('refuses audio over the cap without downloading', async () => {
      d.say(th, '', { attachments: [{ name: 'big.ogg', url: 'u', contentType: 'audio/ogg', size: 26 * 1024 * 1024 }] });
      await a.idle();
      assert.equal(downloads.length, 0);
      assert.match(th.texts[0]!, /too large/);
    });

    it('saves other attachments unopened under the quarantine folder and passes the paths', async () => {
      d.say(th, 'look', {
        attachments: [
          { name: '../../evil name.txt', url: 'https://cdn/a', contentType: 'text/plain', size: 4 },
          { name: 'evil name.txt', url: 'https://cdn/b', contentType: 'text/plain', size: 4 },
        ],
      });
      await a.idle();
      const i = hub.got[0]!;
      assert.equal(i.attachments?.length, 2);
      const q = path.join(tmp, 'q');
      for (const p of i.attachments!) assert.ok(p.startsWith(path.join(q, 'hub-')), p);
      assert.notEqual(i.attachments![0], i.attachments![1]); // same name never overwrites
      assert.match(
        i.text,
        /^look\n\[attachment: \.\.\/\.\.\/evil name\.txt, text\/plain, 4 bytes, saved UNOPENED to .*hub-\d+\/evil name\.txt/,
      );
      assert.ok(fs.existsSync(i.attachments![0]!));
    });

    it('escapes markup in the attachment name shown to the agent', async () => {
      d.say(th, '', {
        attachments: [{ name: 'x](http://evil) [y.txt', url: 'https://cdn/a', contentType: 'text/plain', size: 4 }],
      });
      await a.idle();
      assert.ok(
        hub.got[0]!.text.startsWith('[attachment: x  http:/ /evil   y.txt, text/plain, 4 bytes, saved UNOPENED'),
      );
    });

    it('a failed download is reported and described as not saved', async () => {
      const a2 = new DiscordAdapter({
        client: d as unknown as DClient,
        config: {
          mainChannelId: d.main.id,
          userId: 'U1',
          transcribeCommand: ['t', '{file}'],
          fileRoots: [tmp],
          deny: [],
          quarantineRoot: path.join(tmp, 'q'),
        },
        deps: {
          clock,
          download: async () => {
            throw new Error('HTTP 403');
          },
        },
      });
      a2.attach(hub as unknown as HubApi, auth as unknown as AuthPort);
      const t2 = d.makeThread('t2');
      d.say(t2, '', { attachments: [{ name: 'a.zip', url: 'u', size: 3 }] });
      await a2.idle();
      assert.match(hub.got.at(-1)!.text, /a\.zip, unknown type, 3 bytes, not saved/);
      assert.match(t2.texts[0]!, /Could not save a\.zip: HTTP 403/);
    });

    it('does not read attachments in the main channel', async () => {
      d.say(d.main, '!help', { attachments: [{ name: 'a.zip', url: 'u', size: 3 }] });
      await a.idle();
      assert.equal(downloads.length, 0);
    });
  });

  describe('say', () => {
    it('chunks to 2000 and limits mentions to nobody by default', async () => {
      await a.say(th.id, { text: 'x'.repeat(4500) });
      assert.deepEqual(
        th.sent.map((m) => m.opts.content!.length),
        [2000, 2000, 500],
      );
      for (const m of th.sent) assert.deepEqual(m.opts.allowedMentions, { parse: [] });
    });

    it('a failure part-way reports the delivered chunks and a retry with skip sends only the rest', async () => {
      const text = ['a'.repeat(1900), 'b'.repeat(1900), 'c'.repeat(1900)].join('\n');
      const send = th.send.bind(th);
      let n = 0;
      th.send = async (o) => {
        if (++n === 2) throw new Error('blip');
        return send(o);
      };
      const err = await a.say(th.id, { text }).catch((e: unknown) => e as { sent?: number });
      assert.equal((err as { sent?: number }).sent, 1);
      await a.say(th.id, { text, skip: 1 });
      assert.deepEqual(
        th.texts.map((t) => t[0]),
        ['a', 'b', 'c'],
      );
    });

    it('mention: pings only the owner, on the last chunk', async () => {
      await a.say(th.id, { text: 'done', mention: true });
      assert.equal(th.sent[0]!.opts.content, 'done\n<@U1>');
      assert.deepEqual(th.sent[0]!.opts.allowedMentions, { users: ['U1'] });
      await a.say(th.id, { text: 'y'.repeat(2000), mention: true });
      assert.equal(th.sent.at(-1)!.opts.content, '<@U1>'); // own chunk when it does not fit
      assert.deepEqual(th.sent.at(-1)!.opts.allowedMentions, { users: ['U1'] });
    });

    it('text with @everyone or other users never pings them', async () => {
      await a.say(th.id, { text: '@everyone <@U2>', mention: true });
      assert.deepEqual(th.sent[0]!.opts.allowedMentions, { users: ['U1'] });
    });

    it('target main goes to the main channel', async () => {
      await a.say('main', { text: 'hello' });
      assert.deepEqual(d.main.texts, ['hello']);
    });

    it('attaches valid files, with a note for the others', async () => {
      const ok = path.join(tmp, 'shot.png');
      fs.writeFileSync(ok, 'png');
      const env = path.join(tmp, 'secrets.env.txt');
      fs.writeFileSync(env, 'x');
      const exe = path.join(tmp, 'run.exe');
      fs.writeFileSync(exe, 'x');
      await a.say(th.id, { text: 'here', files: [ok, env, exe, path.join(os.tmpdir(), '..', 'nope.png')] });
      const m = th.sent[0]!;
      assert.deepEqual(m.opts.files, [{ attachment: Buffer.from('png'), name: 'shot.png' }]);
      assert.match(m.opts.content!, /^here\n\(not attached: secrets\.env\.txt: looks like a secret/);
      assert.match(m.opts.content!, /run\.exe: type \.exe not allowed/);
      assert.match(m.opts.content!, /nope\.png: (file not found|outside)/);
    });

    it('refuses a denied file at the adapter', async () => {
      const secret = path.join(tmp, 'hub-token.txt');
      fs.writeFileSync(secret, 'x');
      const a2 = new DiscordAdapter({
        client: d as unknown as DClient,
        config: {
          mainChannelId: d.main.id,
          userId: 'U1',
          fileRoots: [tmp],
          deny: [secret],
          quarantineRoot: tmp,
          transcribeCommand: ['t', '{file}'],
        },
        deps: { clock },
      });
      await a2.say(th.id, { text: 'r', files: [secret] });
      assert.equal(th.sent[0]!.opts.files, undefined);
      assert.match(th.sent[0]!.opts.content!, /hub-token.txt: looks like a secret/);
    });

    it('does not attach a file over the Discord limit (the service routes it to the drop)', async () => {
      const a2 = new DiscordAdapter({
        client: d as unknown as DClient,
        config: {
          mainChannelId: d.main.id,
          userId: 'U1',
          transcribeCommand: ['t', '{file}'],
          fileRoots: [tmp],
          deny: [],
          quarantineRoot: tmp,
          maxDiscordFileBytes: 10,
        },
        deps: { clock },
      });
      const big = path.join(tmp, 'big.log');
      fs.writeFileSync(big, 'x'.repeat(11));
      await a2.say(th.id, { text: 'r', files: [big] });
      assert.equal(th.sent[0]!.opts.files, undefined);
      assert.match(th.sent[0]!.opts.content!, /big\.log: larger than/);
    });

    it('sends the bytes read at validation time, not the path', async () => {
      const f = path.join(tmp, 'late.png');
      fs.writeFileSync(f, 'one');
      await a.say(th.id, { text: 'x', files: [f] });
      fs.writeFileSync(f, 'two');
      assert.ok(Buffer.isBuffer(th.sent[0]!.opts.files![0]!.attachment));
      assert.equal(th.sent[0]!.opts.files![0]!.attachment.toString(), 'one');
    });

    it('files only: sends a placeholder text with the file', async () => {
      const ok = path.join(tmp, 'a.txt');
      fs.writeFileSync(ok, 'a');
      await a.say(th.id, { text: '', files: [ok] });
      assert.equal(th.sent[0]!.opts.content, '​');
      assert.equal(th.sent[0]!.opts.files?.length, 1);
    });

    it('delivers the text when Discord refuses the upload', async () => {
      const ok = path.join(tmp, 'a.txt');
      fs.writeFileSync(ok, 'a');
      th.failSendWithFiles = new Error('413 too big');
      await a.say(th.id, { text: 'hi', files: [ok] });
      assert.equal(th.sent.length, 1);
      assert.match(th.sent[0]!.opts.content!, /hi\n\(files could not be uploaded: 413 too big\)/);
      assert.equal(th.sent[0]!.opts.files, undefined);
    });

    it('empty text without files posts nothing', async () => {
      await a.say(th.id, { text: '' });
      assert.deepEqual(th.sent, []);
    });

    it('a failing send rejects to the caller and does not poison the thread queue', async () => {
      th.failNextSend = new Error('down');
      await assert.rejects(a.say(th.id, { text: 'one' }), /down/);
      await a.say(th.id, { text: 'two' });
      assert.deepEqual(th.texts, ['two']);
    });

    it('rejects for an unknown thread', async () => {
      await assert.rejects(a.say('999999', { text: 'x' }), /not found/);
    });
  });

  describe('threads', () => {
    it('creates a public thread under the main channel', async () => {
      const id = await a.createThread('Fix the thing\nsecond line');
      const t = d.channelMap.get(id)!;
      assert.equal(t.parentId, d.main.id);
      assert.deepEqual(t.created, { name: 'Fix the thing', type: 11, autoArchiveDuration: 10080 });
      await a.say(id, { text: 'works' }); // cached, no fetch needed
      assert.deepEqual(t.texts, ['works']);
    });

    it('thread title is capped at 100 characters', async () => {
      const id = await a.createThread('t'.repeat(300));
      assert.equal(d.channelMap.get(id)!.name.length, 100);
    });

    it('title markers like the router: paused, then question, then scheduled; no live-state icons on Discord', async () => {
      const set = async (name: string, asking: boolean, scheduled: boolean): Promise<void> => {
        await a.setThreadStatus(th.id, { name, asking, scheduled });
        await a.idle();
      };
      await set('work', false, false);
      assert.equal(th.name, 'work');
      await set('work', false, true);
      assert.equal(th.name, '⏰ work');
      await set('work', true, true);
      assert.equal(th.name, '⏳ work');
      await set('⏸ work', true, true);
      assert.equal(th.name, '⏸️ work');
    });

    it('strips old prefixes (state icons, router age labels) and skips no-op renames', async () => {
      th.name = '🟢 🟩 work'; // a title left by the earlier state icons and the router's age labels
      await a.setThreadStatus(th.id, { name: '⏳ 🟡 ⏰ 🟩 💤 work', asking: false, scheduled: false });
      await a.setThreadStatus(th.id, { name: '🟢 work', asking: false, scheduled: false });
      await a.idle();
      assert.deepEqual(th.renames, ['work']);
    });

    it('never renames an archived thread, and logs a rename failure and rejects it', async () => {
      th.archived = true;
      await a.setThreadStatus(th.id, { name: 'work', asking: true, scheduled: false });
      await a.idle();
      assert.deepEqual(th.renames, []);
      th.archived = false;
      th.setName = async () => {
        throw new Error('rate');
      };
      await assert.rejects(a.setThreadStatus(th.id, { name: 'work', asking: true, scheduled: false }), /rate/);
      await a.idle();
      assert.ok(logs.some((l) => l[0] === 'rename'));
    });

    it('queued renames coalesce to the latest name and share the outcome', async () => {
      const first = a.setThreadStatus(th.id, { name: 'work', asking: true, scheduled: false });
      const second = a.setThreadStatus(th.id, { name: 'work', asking: false, scheduled: true });
      await Promise.all([first, second]);
      assert.deepEqual(th.renames, ['⏰ work']);
    });

    it('archiveThread archives and forgets an open question', async () => {
      await a.ask(th.id, Q1());
      await a.archiveThread(th.id);
      assert.equal(th.archived, true);
      d.vote(th.sent[0]!, 'Alpha');
      await a.idle();
      assert.equal(hub.answers.length, 0);
    });

    it('a text question longer than one message is split, never cut', async () => {
      const q = Q1();
      q.questions[0]!.question = 'Q'.repeat(3000);
      await a.ask(th.id, q);
      const parts = th.sent.map((m) => m.opts.content ?? '');
      assert.ok(parts.length >= 2 && parts.every((c) => c.length <= 2000));
      assert.ok(parts.join('\n').includes('Reply with a number'));
    });

    it('archiveThread ignores a thread that is gone', async () => {
      const gone = Object.assign(new Error('x'), { code: 10003 });
      th.setArchived = async () => {
        throw gone;
      };
      await a.archiveThread(th.id);
    });
  });

  describe('typing', () => {
    it('on starts an interval, off stops it', async () => {
      a.typing(th.id, true);
      a.typing(th.id, true);
      await new Promise((r) => setImmediate(r));
      assert.equal(th.typing, 1);
      assert.equal(clock.intervals.size, 1);
      clock.tickIntervals();
      assert.equal(th.typing, 2);
      a.typing(th.id, false);
      assert.equal(clock.intervals.size, 0);
    });

    it('off before the channel resolved leaves no interval', async () => {
      a.typing(th.id, true);
      a.typing(th.id, false);
      await new Promise((r) => setImmediate(r));
      assert.equal(clock.intervals.size, 0);
    });

    it('an unknown channel is logged', async () => {
      a.typing('nope', true);
      await new Promise((r) => setImmediate(r));
      assert.ok(logs.some((l) => l[0] === 'typing'));
      a.typing('nope', true); // can be retried
    });
  });

  describe('questions', () => {
    it('single select: a vote answers with the label, the poll is ended, nothing else is posted', async () => {
      await a.ask(th.id, Q1());
      const m = th.sent[0]!;
      assert.deepEqual(m.opts.allowedMentions, { users: ['U1'] });
      assert.equal(m.content, '<@U1>');
      assert.deepEqual(m.pollData, {
        question: { text: 'Which?' },
        answers: [{ text: 'Alpha' }, { text: 'Beta' }, { text: 'Gamma' }],
        duration: 24,
        allowMultiselect: false,
      });
      d.vote(m, 'Beta', 'U2'); // not the owner
      await a.idle();
      assert.equal(hub.answers.length, 0);
      d.vote(m, 'Beta');
      await a.idle();
      assert.deepEqual(hub.answers, [{ threadId: th.id, requestId: 'R1', answers: { 'Which?': 'Beta' } }]);
      assert.equal(m.poll!.ended, true);
      assert.equal(th.sent.length, 1);
    });

    it('a throwing hub.answer tells the user to reply again', async () => {
      hub.answer = async () => {
        throw new Error('boom');
      };
      await a.ask(th.id, Q1());
      d.say(th, 'Beta');
      await a.idle();
      assert.match(th.texts.at(-1)!, /Could not deliver your answer, please reply again/);
      // the question is kept: the next typed reply is parsed as the answer again
      const calls: unknown[] = [];
      hub.answer = async (...x: unknown[]) => {
        calls.push(x);
        return true;
      };
      d.say(th, 'Alpha');
      await a.idle();
      assert.equal(calls.length, 1);
    });

    it('a failed post leaves no open question, timer or poll vote target', async () => {
      th.failNextSend = new Error('down');
      await assert.rejects(a.ask(th.id, Q1()), /down/);
      assert.equal(clock.timeouts.size, 0);
      await a.ask(th.id, Q1()); // a fresh question works
      assert.equal(th.sent.length, 1);
    });

    it('multi select: votes collect, poll end sends the labels joined', async () => {
      await a.ask(th.id, Q1(true));
      const m = th.sent[0]!;
      d.vote(m, 'Alpha');
      d.vote(m, 'Beta');
      d.vote(m, 'Gamma');
      d.vote(m, 'Beta', 'U1', false);
      await a.idle();
      assert.equal(hub.answers.length, 0);
      d.endPoll(m);
      await a.idle();
      assert.deepEqual(hub.answers[0]!.answers, { 'Which?': 'Alpha, Gamma' });
    });

    it('a poll that ends without a vote still answers', async () => {
      await a.ask(th.id, Q1());
      d.endPoll(th.sent[0]!);
      await a.idle();
      assert.deepEqual(hub.answers[0]!.answers, { 'Which?': '(poll ended without a vote)' });
    });

    it('a typed number answers a single question with the label', async () => {
      await a.ask(th.id, Q1());
      d.say(th, '2');
      await a.idle();
      assert.deepEqual(hub.answers[0]!.answers, { 'Which?': 'Beta' });
      assert.deepEqual(hub.got, []); // not sent to the agent as a message
    });

    it('typed numbers answer a multi question; free text is passed through', async () => {
      await a.ask(th.id, Q1(true));
      d.say(th, '1, 3');
      await a.idle();
      assert.deepEqual(hub.answers[0]!.answers, { 'Which?': 'Alpha, Gamma' });
      await a.ask(th.id, Q1());
      d.say(th, 'something else entirely');
      await a.idle();
      assert.deepEqual(hub.answers[1]!.answers, { 'Which?': 'something else entirely' });
    });

    it('an empty reply (voice only) is not accepted: asks for text', async () => {
      await a.ask(th.id, Q1());
      d.say(th, '', { attachments: [{ name: 'v.ogg', url: 'u', contentType: 'audio/ogg', size: 5 }] });
      await a.idle();
      assert.equal(hub.answers.length, 0);
      assert.equal(downloads.length, 0);
      assert.match(
        th.texts[1]!,
        /Please answer in text \(voice is not read while a question is open\)\.\nWhich\?\n1\. Alpha - first/,
      );
    });

    it('falls back to a numbered text question when the poll limits are exceeded', async () => {
      const q = Q1();
      q.questions[0]!.question = 'q'.repeat(301);
      await a.ask(th.id, q);
      const m = th.sent[0]!;
      assert.equal(m.pollData, undefined);
      assert.match(
        m.opts.content!,
        /^<@U1> q+\n1\. Alpha - first\n2\. Beta\n3\. Gamma\nReply with a number or your own text\.$/,
      );
      assert.ok(m.opts.content!.length <= 2000);
      d.say(th, '3');
      await a.idle();
      assert.deepEqual(hub.answers[0]!.answers, { [q.questions[0]!.question]: 'Gamma' });
    });

    it('several questions are asked one after the other and answered together', async () => {
      const q = Q1();
      q.questions.push({
        question: 'Second?',
        header: 'h2',
        multiSelect: false,
        options: [
          { label: 'Yes', description: '' },
          { label: 'No', description: '' },
        ],
      });
      await a.ask(th.id, q);
      d.vote(th.sent[0]!, 'Alpha');
      await a.idle();
      assert.equal(th.sent.length, 2);
      assert.equal(hub.answers.length, 0);
      d.vote(th.sent[1]!, 'No');
      await a.idle();
      assert.deepEqual(hub.answers[0]!.answers, { 'Which?': 'Alpha', 'Second?': 'No' });
    });

    it('a failed follow-up question delivers the partial answers with a marker and tells the user', async () => {
      const q = Q1();
      q.questions.push({
        question: 'Second?',
        header: 'h2',
        multiSelect: false,
        options: [{ label: 'Yes', description: '' }],
      });
      await a.ask(th.id, q);
      th.failNextSend = new Error('boom');
      d.vote(th.sent[0]!, 'Alpha');
      await a.idle();
      assert.deepEqual(hub.answers[0]!.answers, { 'Which?': 'Alpha', 'Second?': '(could not ask)' });
      assert.ok(th.texts.some((x) => /Could not post the next question/.test(x)));
    });

    it('a timeout answers so the turn does not block forever', async () => {
      await a.ask(th.id, Q1());
      clock.fireTimeouts();
      await a.idle();
      assert.deepEqual(hub.answers[0]!.answers, { 'Which?': '(no answer: the question timed out)' });
    });

    it('a multi-select timeout sends what was selected', async () => {
      await a.ask(th.id, Q1(true));
      d.vote(th.sent[0]!, 'Beta');
      clock.fireTimeouts();
      await a.idle();
      assert.deepEqual(hub.answers[0]!.answers, { 'Which?': 'Beta' });
    });

    it('a poll that cannot be ended is logged and cancelAsk still completes', async () => {
      await a.ask(th.id, Q1());
      th.sent[0]!.poll!.end = async () => {
        throw new Error('Unknown Message');
      };
      await a.cancelAsk(th.id);
      await a.idle();
      assert.ok(logs.some((l) => l[0] === 'poll end failed' && l[1] === th.id));
    });

    it('cancelAsk ends the poll and later votes or replies go nowhere as answers', async () => {
      await a.ask(th.id, Q1());
      await a.cancelAsk(th.id);
      assert.equal(th.sent[0]!.poll!.ended, true);
      assert.equal(clock.timeouts.size, 0);
      d.vote(th.sent[0]!, 'Alpha');
      d.say(th, '1'); // plain message now
      await a.idle();
      assert.equal(hub.answers.length, 0);
      assert.deepEqual(
        hub.got.map((i) => i.text),
        ['1'],
      );
    });

    it('commands are not taken as answers', async () => {
      await a.ask(th.id, Q1());
      d.say(th, '!stop');
      await a.idle();
      assert.deepEqual(
        hub.got.map((i) => i.text),
        ['!stop'],
      );
      assert.equal(hub.answers.length, 0);
    });

    it('when the hub says the question is gone, a typed reply goes to the agent as a message', async () => {
      hub.answerOk = false;
      await a.ask(th.id, Q1());
      d.say(th, '1');
      await a.idle();
      assert.equal(hub.answers.length, 1);
      assert.deepEqual(
        hub.got.map((i) => i.text),
        ['1'],
      );
    });

    it('a hub error on answer is logged', async () => {
      hub.answer = async () => {
        throw new Error('net');
      };
      await a.ask(th.id, Q1());
      d.vote(th.sent[0]!, 'Alpha');
      await a.idle();
      assert.ok(logs.some((l) => l[0] === 'answer'));
    });

    it('asking again replaces the earlier question', async () => {
      await a.ask(th.id, Q1());
      const first = th.sent[0]!;
      await a.ask(th.id, { ...Q1(), requestId: 'R2' });
      assert.equal(first.poll!.ended, true);
      d.vote(th.sent[1]!, 'Alpha');
      await a.idle();
      assert.equal(hub.answers[0]!.requestId, 'R2');
    });
  });

  describe('lists and buttons', () => {
    const sched = (id: number, threadId: string, text = 'do it'): ScheduleItem => ({
      id,
      kind: 'session',
      threadId,
      due: Date.UTC(2026, 11, 20, 15, 0),
      text,
      status: 'open',
    });

    it('renders schedules as Components V2 with Cancel buttons and no mentions', async () => {
      await a.sayResult(th.id, {
        kind: 'schedules',
        scope: 'here',
        byThread: false,
        items: [sched(3, th.id), sched(4, th.id)],
      });
      const m = th.sent[0]!;
      assert.equal(m.opts.flags, 32768);
      assert.equal(m.opts.content, undefined);
      assert.deepEqual(m.opts.allowedMentions, { parse: [] });
      const ids = (m.opts.components as { accessory: { custom_id: string } }[])
        .filter((c) => c.accessory)
        .map((c) => c.accessory.custom_id);
      assert.deepEqual(ids, ['sched-cancel:3', 'sched-cancel:4']);
    });

    it('main scope groups by thread with headers; closed items are not listed', async () => {
      const done = { ...sched(9, th.id), status: 'fired' as const };
      await a.sayResult('main', {
        kind: 'schedules',
        scope: 'all',
        byThread: true,
        items: [sched(1, 'main'), sched(2, th.id), done],
      });
      const comps = d.main.sent[0]!.opts.components as { type: number; content?: string }[];
      const heads = comps.filter((c) => c.type === 10).map((c) => c.content);
      assert.deepEqual(heads, ['**Main channel**', `**<#${th.id}>**`]);
      assert.equal(JSON.stringify(comps).includes('sched-cancel:9'), false);
    });

    it('nothing open: a plain note instead of an empty list', async () => {
      await a.sayResult(th.id, { kind: 'schedules', scope: 'here', byThread: false, items: [] });
      assert.deepEqual(th.texts, ['Nothing scheduled.']);
    });

    it('cancel button: cancels, removes the item from the message, owner only', async () => {
      await a.sayResult(th.id, {
        kind: 'schedules',
        scope: 'here',
        byThread: false,
        items: [sched(3, th.id), sched(4, th.id)],
      });
      const m = th.sent[0]!;
      const stranger = d.press(m, 'sched-cancel:3', 'U2');
      await a.idle();
      assert.deepEqual(hub.cancelled, []);
      assert.deepEqual(stranger.updated, []);
      const i = d.press(m, 'sched-cancel:3');
      await a.idle();
      assert.deepEqual(hub.cancelled, [3]);
      assert.equal(i.updated[0]!.flags, 32768);
      const left = JSON.stringify(i.updated[0]!.components);
      assert.ok(!left.includes('sched-cancel:3') && left.includes('sched-cancel:4'));
      const last = d.press(m, 'sched-cancel:4'); // last item: the list is replaced by a note
      await a.idle();
      assert.match(JSON.stringify(last.updated[0]!.components), /Nothing left in this list/);
      assert.equal(th.sent.length, 1); // buttons never post new messages
    });

    it('button chains are keyed by message and the tails map empties when they settle', async () => {
      await a.sayResult(th.id, { kind: 'schedules', scope: 'here', byThread: false, items: [sched(3, th.id)] });
      const tails = (a as unknown as { tails: Map<string, unknown> }).tails;
      for (let k = 0; k < 5; k++) d.press(th.sent[0]!, 'sched-cancel:3');
      await a.idle();
      await new Promise((r) => setImmediate(r));
      assert.equal(tails.size, 0);
    });

    it('todos: Done buttons, completed items disabled, press calls setTodoDone', async () => {
      await a.sayResult(th.id, {
        kind: 'todos',
        scope: 'here',
        byThread: false,
        done: false,
        items: [
          { id: 7, threadId: th.id, text: 'write docs', created: 1 },
          { id: 8, threadId: th.id, text: 'old', created: 1, done: 2 },
        ],
      });
      const comps = th.sent[0]!.opts.components as {
        accessory: { custom_id: string; label: string; disabled: boolean };
      }[];
      assert.deepEqual(
        comps.filter((c) => c.accessory).map((c) => [c.accessory.custom_id, c.accessory.label, c.accessory.disabled]),
        [
          ['todo-done:7', '☐ Done', false],
          ['todo-done:8', '✔', true],
        ],
      );
      const i = d.press(th.sent[0]!, 'todo-done:7');
      await a.idle();
      assert.deepEqual(hub.done, [[7, true]]);
      assert.ok(!JSON.stringify(i.updated[0]!.components).includes('todo-done:7'));
    });

    it('splits long lists into several messages (40 component cap)', async () => {
      const items = Array.from({ length: 30 }, (_, n) => sched(n + 1, th.id));
      await a.sayResult(th.id, { kind: 'schedules', scope: 'here', byThread: false, items });
      assert.ok(th.sent.length >= 2);
      for (const m of th.sent) assert.ok(m.components.length * 3 <= 40 + 20);
    });

    it('todos in an empty list are a plain note', async () => {
      await a.sayResult(th.id, { kind: 'todos', scope: 'here', byThread: true, done: false, items: [] });
      assert.deepEqual(th.texts, ['No to-dos.']);
    });

    it('a hub result of kind schedules from a message is rendered', async () => {
      hub.reply = () => ({ kind: 'schedules', scope: 'here', byThread: false, items: [sched(5, th.id)] });
      d.say(th, '!schedules');
      await a.idle();
      assert.equal(th.sent[0]!.opts.flags, 32768);
    });
  });

  describe('sign-in', () => {
    const req = {
      id: 'req1',
      codes: ['4821', '7305', '1166'] as [string, string, string],
      userAgent: 'Mozilla <@everyone> `x`',
      source: '192.168.1.5',
      expiresAt: 1_800_000_000_000,
    };

    it('shows only a coarse browser label, never the raw user agent or a link', async () => {
      await a.postRequest({
        ...req,
        source: 'x [click](http://evil.example) http://evil.example',
        userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/120 [click](http://evil.example) http://evil.example',
      });
      const c = d.main.sent[0]!.opts.content!;
      assert.match(c, /Chrome on Windows/);
      assert.ok(!c.includes('://') && !/\]\(/.test(c));
      assert.ok(!c.includes('Mozilla'));
      await a.postRequest({ ...req, userAgent: 'curl <x>' });
      assert.match(d.main.sent[1]!.opts.content!, /unknown browser/);
    });

    it('posts three code buttons and Deny to the main channel, mentioning only the owner, no link or secret', async () => {
      const ref = await a.postRequest(req);
      const m = d.main.sent[0]!;
      assert.equal(ref, m.id);
      assert.deepEqual(m.opts.allowedMentions, { users: ['U1'] });
      const row = (
        m.opts.components as { type: number; components: { label: string; custom_id: string; style: number }[] }[]
      )[0]!;
      assert.equal(row.type, 1);
      assert.deepEqual(
        row.components.map((b) => [b.label, b.custom_id]),
        [
          ['4821', 'signin:req1:4821'],
          ['7305', 'signin:req1:7305'],
          ['1166', 'signin:req1:1166'],
          ['Deny', 'signin-deny:req1'],
        ],
      );
      assert.equal(row.components[3]!.style, 4);
      assert.ok(!/https?:\/\//.test(m.opts.content!));
      assert.ok(!m.opts.content!.includes('@everyone'));
      assert.match(m.opts.content!, /192\.168\.1\.5/);
    });

    it('a code button resolves with the code and acknowledges; Deny resolves deny', async () => {
      await a.postRequest(req);
      const m = d.main.sent[0]!;
      const i1 = d.press(m, 'signin:req1:7305');
      await a.idle();
      assert.equal(i1.deferred, 1);
      const i2 = d.press(m, 'signin-deny:req1');
      await a.idle();
      assert.equal(i2.deferred, 1);
      assert.deepEqual(auth.resolved, [
        ['req1', { code: '7305' }],
        ['req1', { deny: true }],
      ]);
    });

    it('ignores presses from anyone but the owner', async () => {
      await a.postRequest(req);
      const i = d.press(d.main.sent[0]!, 'signin:req1:4821', 'U2');
      await a.idle();
      assert.equal(i.deferred, 0);
      assert.deepEqual(auth.resolved, []);
    });

    it('request ids with colons still split on the last colon', async () => {
      await a.postRequest({ ...req, id: 'a:b' });
      d.press(d.main.sent[0]!, 'signin:a:b:4821');
      await a.idle();
      assert.deepEqual(auth.resolved, [['a:b', { code: '4821' }]]);
    });

    it('deleteRequest deletes the message and tolerates one already gone', async () => {
      const ref = await a.postRequest(req);
      await a.deleteRequest(ref);
      assert.equal(d.main.sent[0]!.deleted, true);
      await a.deleteRequest(ref);
      await a.deleteRequest('does-not-exist');
    });

    it('notify posts text in main and pings the owner', async () => {
      await a.notify('Sign-in locked for one hour.');
      assert.equal(d.main.sent[0]!.opts.content, 'Sign-in locked for one hour.\n<@U1>');
      assert.deepEqual(d.main.sent[0]!.opts.allowedMentions, { users: ['U1'] });
    });
  });

  describe('gateway events', () => {
    it('reports the gateway state to the hub', () => {
      d.emit('shardDisconnect', {}, 0);
      d.emit('shardResume', 0);
      d.emit('clientReady');
      assert.deepEqual(hub.up, [false, true, true]);
    });

    it('shardReady marks Discord up', () => {
      d.emit('shardReady', 0);
      assert.deepEqual(hub.up, [true]);
    });

    it('logs disconnects and errors only', () => {
      d.emit('shardDisconnect', {}, 0);
      d.emit('shardReconnecting', 0);
      d.emit('shardResume', 0);
      d.emit('error', new Error('x'));
      assert.equal(logs.length, 4);
      assert.deepEqual(d.main.sent, []);
    });

    it('ignores non-button interactions and unknown buttons', () => {
      d.emit('interactionCreate', { isButton: () => false });
      d.emit('interactionCreate', { isButton: () => true, user: { id: 'U1' }, customId: 'other:1' });
      d.emit('interactionCreate', { isButton: () => true, user: { id: 'U1' }, customId: 'sched-cancel:abc' });
    });
  });
});

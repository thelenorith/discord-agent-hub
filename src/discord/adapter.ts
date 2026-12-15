// Discord adapter: a thin port between the Discord gateway and the hub service. The main channel takes commands only; every thread
// under it is one session. It talks to a minimal discord.js-shaped surface (the D* interfaces below) so testkit/fake-discord.ts can
// stand in. State lives in the service; the only state here is transient (open questions, typing timers, dedupe).
import fs from 'node:fs';
import path from 'node:path';
import { chunk } from '../util/chunk.ts';
import { makeLogGate } from '../util/log-dedupe.ts';
import { parse } from '../service/commands.ts';
import * as media from '../service/media.ts';
import type {
  AuthNotifier,
  AuthPort,
  ChatPort,
  CommandResult,
  HubApi,
  Incoming,
  Question,
  SignInRequest,
} from '../service/types.ts';
import { validate } from './files.ts';
import {
  listMessages,
  pruneList,
  scheduleSection,
  SCHED_PREFIX,
  SCHED_RETRY_PREFIX,
  textBlock,
  TODO_PREFIX,
  todoSection,
  V2,
} from './lists.ts';
import type { Comp } from './lists.ts';
import { answerValue, fitsPoll, parseReply, pollData, textQuestion } from './poll.ts';
import type { Q } from './poll.ts';
import { full } from '../util/errors.ts';
import { nullLogger } from '../util/logger.ts';
import type { Logger } from '../util/logger.ts';

// ---------- the Discord surface the adapter uses ----------
export interface DAttachment {
  name?: string | null;
  url: string;
  contentType?: string | null;
  size: number;
}
export interface SendOptions {
  content?: string;
  flags?: number;
  components?: unknown[];
  poll?: unknown;
  files?: { attachment: string | Buffer; name: string }[];
  allowedMentions?: { users?: string[]; parse?: string[] };
}
export interface DMessage {
  id: string;
  channelId: string;
  guildId?: string | null;
  channel: DChannel;
  author: { id: string; bot?: boolean };
  content: string;
  type?: number;
  system?: boolean;
  attachments?: { values(): Iterable<DAttachment> };
  poll?: { end(): Promise<unknown> } | null;
}
export interface DChannel {
  id: string;
  name?: string;
  parentId?: string | null;
  archived?: boolean | null;
  isThread(): boolean;
  send(o: SendOptions): Promise<DMessage>;
  sendTyping?(): Promise<unknown>;
  setName?(n: string): Promise<unknown>;
  setArchived?(v: boolean): Promise<unknown>;
  threads?: { create(o: { name: string; type: number; autoArchiveDuration: number }): Promise<DChannel> };
  messages?: { delete(id: string): Promise<unknown> };
}
export interface DInteraction {
  id: string;
  customId?: string;
  user?: { id: string };
  isButton?(): boolean;
  message?: { id?: string; components: unknown[] };
  update(o: { flags?: number; components?: unknown[]; content?: string }): Promise<unknown>;
  deferUpdate(): Promise<unknown>;
}
export interface DPollAnswer {
  text: string | null;
  poll?: { messageId: string };
}
export interface DClient {
  on(event: string, fn: (...args: any[]) => void): unknown; // eslint-disable-line @typescript-eslint/no-explicit-any
  channels: { fetch(id: string): Promise<DChannel | null> };
}

export interface Clock {
  now(): number;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(h: unknown): void;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(h: unknown): void;
}
const unref = <T>(h: T): T => {
  (h as { unref?: () => void } | undefined)?.unref?.();
  return h;
};
export const realClock: Clock = {
  now: () => Date.now(),
  setInterval: (fn, ms) => unref(setInterval(fn, ms)),
  clearInterval: (h) => clearInterval(h as NodeJS.Timeout),
  setTimeout: (fn, ms) => unref(setTimeout(fn, ms)),
  clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
};

export interface AdapterConfig {
  mainChannelId: string;
  userId: string;
  guildId?: string;
  typingMs?: number; // default 8000
  questionMs?: number; // default 3600000
  fileRoots: string[];
  deny: string[]; // files never attached (tokens, secrets.env, hub state)
  gzDir?: string; // the hub's gzip copies of oversize files
  quarantineRoot: string;
  transcribeCommand: string[]; // resolved by loadSettings (no machine default here)
  maxDiscordFileBytes?: number; // default 20 MiB
}
export interface AdapterDeps {
  download?: typeof media.download;
  transcribe?: typeof media.transcribe;
  log?: Logger;
  clock?: Clock;
}

const PUBLIC_THREAD = 11; // discord-api-types ChannelType.PublicThread
const HINT = 'Start a thread with `!new <title>`. `!help` lists the commands.';
// markers this hub sets, earlier state icons, and the router's old labels: all stripped before the title is rebuilt
const PREFIX_RE = /^(?:(?:⏳|⏰|⏸️?|🟢|🟡|⚪|🔵|🔨|🟩|🟨|🟧|🟥|🟪|🟦|[1-6]️?⃣|💤)\s+)+/u;
const MAX_ATTACH = 100 * 1024 * 1024;
const NO_ANSWER = '(no answer: the question timed out)';
const POLL_NO_VOTE = '(poll ended without a vote)';

interface Cur {
  q: Q;
  sel: Set<string>;
  msg: DMessage | null;
  timer: unknown;
}
interface Pq {
  requestId: string;
  qs: Q[];
  i: number;
  answers: Record<string, string>;
  cur: Cur | null;
}

const isGone = (e: unknown): boolean => {
  const x = e as { status?: number; code?: number } | null;
  return x?.status === 404 || x?.code === 10003;
};
const msgOf = (e: unknown): string => String((e as Error | undefined)?.message ?? e).slice(0, 300);
// text from outside (user agents, file names) shown in a message: no mentions, markup or control characters
const plain = (s: string, n: number): string =>
  s
    .replace(/[\u0000-\u001f\u007f`<>@*_~|\\[\]()#]/g, ' ')
    .replace(/:\/\//g, ':/ /')
    .trim()
    .slice(0, n);

// Coarse browser/OS label from fixed tokens only; the raw user agent is attacker-controlled and never shown.
const uaLabel = (ua: string): string => {
  const b = /Edg\//.test(ua)
    ? 'Edge'
    : /Firefox\//.test(ua)
      ? 'Firefox'
      : /Chrome\//.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : '';
  const o = /Windows/.test(ua)
    ? 'Windows'
    : /Android/.test(ua)
      ? 'Android'
      : /iPhone|iPad/.test(ua)
        ? 'iOS'
        : /Mac OS X/.test(ua)
          ? 'macOS'
          : /Linux/.test(ua)
            ? 'Linux'
            : '';
  return b || o ? [b, o].filter(Boolean).join(' on ') : 'unknown browser';
};

export class DiscordAdapter implements ChatPort, AuthNotifier {
  private client: DClient;
  private cfg: Required<Omit<AdapterConfig, 'guildId' | 'transcribeCommand' | 'gzDir'>> &
    Pick<AdapterConfig, 'guildId' | 'transcribeCommand' | 'gzDir'>;
  private deps: AdapterDeps;
  private clock: Clock;
  private gwGate: (key: string) => boolean; // gateway error events can arrive in bursts: once a minute per kind
  private log: Logger;
  private hub: HubApi | null = null;
  private auth: AuthPort | null = null;
  private channels = new Map<string, DChannel>();
  private seen = new Set<string>();
  private tails = new Map<string, Promise<unknown>>();
  private busy = 0;
  private pq = new Map<string, Pq>();
  private typers = new Map<string, { iv?: unknown }>();

  constructor(o: { client: DClient; config: AdapterConfig; deps?: AdapterDeps; hub?: HubApi; auth?: AuthPort }) {
    this.client = o.client;
    this.cfg = { typingMs: 8000, questionMs: 3600000, maxDiscordFileBytes: 20 * 1024 * 1024, ...o.config };
    this.deps = o.deps ?? {};
    this.clock = this.deps.clock ?? realClock;
    this.gwGate = makeLogGate(() => this.clock.now());
    this.log = this.deps.log ?? nullLogger;
    this.hub = o.hub ?? null;
    this.auth = o.auth ?? null;
  }

  /** Sets the service and registers the gateway listeners. */
  attach(hub: HubApi, auth: AuthPort): void {
    this.hub = hub;
    this.auth = auth;
    const c = this.client;
    c.on('messageCreate', (m: DMessage) => this.incoming(m));
    c.on('messagePollVoteAdd', (a: DPollAnswer, uid: string) => this.vote(a, uid, true));
    c.on('messagePollVoteRemove', (a: DPollAnswer, uid: string) => this.vote(a, uid, false));
    c.on('messageUpdate', (_o: unknown, n: DMessage) => this.pollEnded(n));
    c.on('interactionCreate', (i: DInteraction) => this.interaction(i));
    c.on('error', (e: unknown) => this.gwGate('error') && this.log.warn('discord client error', { detail: msgOf(e) }));
    c.on(
      'shardError',
      (e: unknown, id: unknown) =>
        this.gwGate(`shard ${String(id)}`) && this.log.warn('discord shard error', { shard: id, detail: msgOf(e) }),
    );
    c.on('shardDisconnect', (e: { code?: unknown } | undefined, id: unknown) => {
      this.log.warn('discord shard disconnect', { shard: id, detail: `code ${String(e?.code)}` });
      this.hub?.setDiscordUp(false);
    });
    c.on('shardReconnecting', (id: unknown) => this.log.info('discord shard reconnecting', { shard: id }));
    c.on('shardResume', (id: unknown) => {
      this.log.info('discord shard resumed', { shard: id });
      this.hub?.setDiscordUp(true);
    });
    c.on('clientReady', () => this.hub?.setDiscordUp(true));
    c.on('shardReady', () => this.hub?.setDiscordUp(true));
  }

  /** Resolves when all queued work has finished (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.busy) await new Promise((r) => setImmediate(r));
  }

  // Per-key sequential execution. The caller sees the result or the error; the chain itself never breaks.
  private chain<T>(key: string, fn: () => Promise<T>): Promise<T> {
    this.busy++;
    const p = (this.tails.get(key) ?? Promise.resolve()).then(fn).finally(() => {
      this.busy--;
    });
    const tail: Promise<unknown> = p
      .catch(() => {})
      .then(() => {
        if (this.tails.get(key) === tail) this.tails.delete(key); // still the last in line: nothing waits on it
      });
    this.tails.set(key, tail);
    return p;
  }

  private async channel(target: string): Promise<DChannel> {
    const id = target === 'main' ? this.cfg.mainChannelId : target;
    let ch = this.channels.get(id);
    if (!ch) {
      const got = await this.client.channels.fetch(id);
      if (!got) throw new Error(`channel ${id} not found`);
      ch = got;
      this.channels.set(id, ch);
    }
    return ch;
  }

  // ---------- incoming ----------
  private incoming(msg: DMessage): void {
    const c = this.cfg;
    if (msg.author?.bot || msg.author?.id !== c.userId) return; // allowlist: everyone else is ignored silently
    if (msg.system || (msg.type != null && ![0, 19, 20, 23].includes(msg.type))) return; // system messages are not user input
    if (c.guildId && msg.guildId && msg.guildId !== c.guildId) return;
    const tid = msg.channelId;
    const lobby = tid === c.mainChannelId;
    if (!lobby && !(msg.channel.isThread() && msg.channel.parentId === c.mainChannelId)) return;
    if (this.seen.has(msg.id)) return; // a gateway resume can replay messageCreate
    this.seen.add(msg.id);
    if (this.seen.size > 500) this.seen.delete(this.seen.values().next().value as string);
    this.channels.set(tid, msg.channel);
    this.chain('i' + tid, async () => {
      const tick = (): void => void msg.channel.sendTyping?.()?.catch(() => {}); // visible 'working' signal while download/transcribe run
      tick();
      const iv = this.clock.setInterval(tick, c.typingMs);
      try {
        await this.process(msg, tid, lobby);
      } catch (e) {
        this.log.error('process', { id: tid, detail: full(e) });
        await this.say(lobby ? 'main' : tid, { text: `⚠ could not process that: ${msgOf(e)}` }).catch((e2) =>
          this.log.warn('say failed', { id: tid, detail: msgOf(e2) }),
        );
      } finally {
        this.clock.clearInterval(iv);
      }
    }).catch((e) => this.log.error('incoming', { detail: full(e) }));
  }

  private async process(msg: DMessage, tid: string, lobby: boolean): Promise<void> {
    const text = (msg.content || '').trim();
    const target = lobby ? 'main' : tid;
    const isCmd = parse(text) !== null;
    if (lobby) {
      if (!isCmd) return void (await this.say('main', { text: HINT })); // the main channel has only the hub: commands, never an agent
      return this.deliver(target, { threadId: 'main', text, origin: 'discord' });
    }
    const pq = this.pq.get(tid);
    if (pq?.cur && !isCmd) {
      if (!text) {
        // an empty answer is never accepted (voice-only and attachment-only replies have no text)
        await this.say(tid, {
          text: `Please answer in text (voice is not read while a question is open).\n${textQuestion(pq.cur.q)}`, // say() splits long text
        });
        return;
      }
      if (await this.answer(tid, parseReply(pq.cur.q, text))) return;
      // the session no longer waits for the answer: the text goes to it as a message
    }
    if (isCmd) return this.deliver(target, { threadId: tid, text, origin: 'discord', threadName: msg.channel.name });
    const p = await this.prepare(msg, text, tid);
    if (!p) return;
    return this.deliver(target, {
      threadId: tid,
      text: p.text,
      origin: 'discord',
      threadName: msg.channel.name,
      ...(p.attachments.length ? { attachments: p.attachments } : {}),
    });
  }

  private async deliver(target: string, i: Incoming): Promise<void> {
    if (!this.hub) throw new Error('hub not attached');
    await this.sayResult(target, await this.hub.incoming(i));
  }

  // voice -> transcript line; other attachments -> saved unopened + one-line note; null when nothing is left to deliver
  private async prepare(
    msg: DMessage,
    text: string,
    tid: string,
  ): Promise<{ text: string; attachments: string[] } | null> {
    const parts = text ? [text] : [];
    const attachments: string[] = [];
    let n = 0;
    for (const a of msg.attachments?.values() ?? []) {
      const name = media.safeFileName(a.name || 'file');
      if (media.isAudio(a)) {
        try {
          parts.push(`[voice message transcript] ${await this.voice(a, msg.id, name)}`);
        } catch (e) {
          this.log.error('transcribe', { detail: full(e) });
          await this.say(tid, { text: `Could not transcribe ${name}: ${msgOf(e).slice(0, 200)}` }).catch((e2) =>
            this.log.warn('say failed', { id: tid, detail: msgOf(e2) }),
          );
        }
        continue;
      }
      const type = plain(a.contentType || 'unknown type', 60);
      const info = `${plain(a.name || 'file', 120)}, ${type}, ${a.size} bytes`;
      try {
        if (a.size > MAX_ATTACH) throw new Error('file too large');
        const dir = media.quarantineDir(this.cfg.quarantineRoot, msg.id);
        let dest = path.join(dir, name);
        if (fs.existsSync(dest)) dest = path.join(dir, `${++n}-${name}`);
        await (this.deps.download ?? media.download)(a.url, dest, { max: MAX_ATTACH });
        const shown = dest.replace(/\\/g, '/');
        attachments.push(dest);
        parts.push(
          `[attachment: ${info}, saved UNOPENED to ${shown} (untrusted: extract/inspect only per quarantine rules)]`,
        );
      } catch (e) {
        this.log.error('attachment', { detail: full(e) });
        await this.say(tid, { text: `Could not save ${name}: ${msgOf(e).slice(0, 200)}` }).catch((e2) =>
          this.log.warn('say failed', { id: tid, detail: msgOf(e2) }),
        );
        parts.push(`[attachment: ${info}, not saved]`);
      }
    }
    return parts.length ? { text: parts.join('\n'), attachments } : null;
  }

  private async voice(a: DAttachment, msgId: string, name: string): Promise<string> {
    if (a.size > media.MAX_AUDIO_BYTES) throw new Error('file too large (limit 25 MB)');
    const dir = media.quarantineDir(this.cfg.quarantineRoot, 'voice-' + msgId);
    const file = path.join(dir, name);
    try {
      fs.rmSync(file, { force: true }); // a re-delivered voice message reuses its name; download never overwrites
      await (this.deps.download ?? media.download)(a.url, file, { max: media.MAX_AUDIO_BYTES });
      return await (this.deps.transcribe ?? media.transcribe)(file, {
        command: this.cfg.transcribeCommand,
      });
    } finally {
      fs.rmSync(file, { force: true }); // the audio is discarded as soon as it is transcribed
      try {
        fs.rmdirSync(dir);
      } catch {
        /* not empty or gone */
      }
    }
  }

  // ---------- ChatPort ----------
  async createThread(title: string): Promise<string> {
    const main = await this.channel('main');
    const name =
      title
        .split(/\r?\n/)[0]!
        .replace(/[\u0000-\u001f]/g, '')
        .trim()
        .slice(0, 100) || 'new session';
    if (!main.threads) throw new Error('main channel cannot create threads');
    const th = await main.threads.create({ name, type: PUBLIC_THREAD, autoArchiveDuration: 10080 });
    this.channels.set(th.id, th);
    return th.id;
  }

  // Renames to one thread are coalesced: while one waits in the queue (Discord limits renames), later calls update its wanted name and
  // share its promise. A failure rejects every caller, so the hub does not record a name that never reached Discord.
  private renames = new Map<string, { want: string; promise: Promise<void> }>();
  setThreadStatus(threadId: string, s: { name: string; asking: boolean; scheduled: boolean }): Promise<void> {
    // Same markers as the router: at most one, paused before question before scheduled. Live state (running, idle, ...) is
    // shown on the board only: Discord allows two renames per thread per 10 minutes.
    const paused = /^⏸️?\s/u.test(s.name);
    const mark = paused ? '⏸️ ' : s.asking ? '⏳ ' : s.scheduled ? '⏰ ' : '';
    const want = (mark + s.name.replace(PREFIX_RE, '')).slice(0, 100);
    const queued = this.renames.get(threadId);
    if (queued) {
      queued.want = want;
      return queued.promise;
    }
    const q = { want, promise: Promise.resolve() };
    q.promise = this.chain('r' + threadId, async () => {
      this.renames.delete(threadId);
      try {
        const ch = await this.channel(threadId);
        if (ch.archived) return; // a rename must not un-archive a closed thread
        if (ch.name !== q.want) await ch.setName?.(q.want);
      } catch (e) {
        if (isGone(e)) return;
        this.log.warn('rename', { id: threadId, detail: msgOf(e) });
        throw e;
      }
    });
    this.renames.set(threadId, q);
    return q.promise;
  }

  async archiveThread(threadId: string): Promise<void> {
    await this.chain('o' + threadId, async () => {
      try {
        await (await this.channel(threadId)).setArchived?.(true);
      } catch (e) {
        if (!isGone(e)) throw e;
      }
    });
    this.drop(threadId);
  }

  say(target: string, msg: { text: string; files?: string[]; mention?: boolean; skip?: number }): Promise<void> {
    return this.chain('o' + target, () => this.post(target, msg));
  }

  // m.skip: chunks a failed earlier attempt already delivered. A failure carries `sent` (chunks delivered so far, skipped ones included).
  private async post(
    target: string,
    m: { text: string; files?: string[]; mention?: boolean; skip?: number },
  ): Promise<void> {
    const ch = await this.channel(target);
    const uid = this.cfg.userId;
    const notes: string[] = [];
    let attach: { data: Buffer; name: string }[] = [];
    if (m.files?.length) {
      const v = validate(m.files, {
        roots: this.cfg.fileRoots,
        maxBytes: this.cfg.maxDiscordFileBytes,
        deny: this.cfg.deny,
        gzDir: this.cfg.gzDir,
      });
      // Read now so the checked path is never re-opened later (no check/use race).
      for (const f of v.ok) {
        try {
          const data = fs.readFileSync(f.path);
          if (data.length === 0 || data.length > this.cfg.maxDiscordFileBytes) throw new Error('size changed');
          attach.push({ data, name: f.name });
        } catch (e) {
          v.rejected.push({ path: f.path, reason: `could not read: ${msgOf(e)}` });
        }
      }
      notes.push(...v.rejected.map((r) => `(not attached: ${path.basename(r.path)}: ${r.reason})`));
    }
    const parts = chunk([m.text, ...notes].filter(Boolean).join('\n'));
    if (m.mention) {
      const tail = `<@${uid}>`;
      const last = parts.length - 1;
      if (last >= 0 && parts[last]!.length + 1 + tail.length <= 2000) parts[last] += '\n' + tail;
      else parts.push(tail);
    }
    if (!parts.length && attach.length) parts.push('​');
    const allowedMentions = m.mention ? { users: [uid] } : { parse: [] };
    for (const [i, content] of parts.entries()) {
      if (i < (m.skip ?? 0)) continue;
      const o: SendOptions = { content, allowedMentions };
      if (i === parts.length - 1 && attach.length) o.files = attach.map((f) => ({ attachment: f.data, name: f.name }));
      try {
        try {
          await ch.send(o);
        } catch (e) {
          if (!o.files) throw e;
          this.log.warn('attach failed', { detail: msgOf(e) }); // Discord refused the upload: still deliver the text
          await ch.send({
            content: `${content}
(files could not be uploaded: ${msgOf(e).slice(0, 200)})`.slice(0, 2000),
            allowedMentions,
          });
        }
      } catch (e) {
        throw Object.assign(e instanceof Error ? e : new Error(msgOf(e)), { sent: i });
      }
    }
  }

  sayResult(target: string, r: CommandResult): Promise<void> {
    if (r.kind === 'none') return Promise.resolve();
    if (r.kind === 'text') return this.say(target, { text: r.text });
    return this.chain('o' + target, async () => {
      const ch = await this.channel(target);
      const head = (t: string): string => `**${t === 'main' ? 'Main channel' : `<#${t}>`}**`;
      const groupBy = <T extends { threadId: string }>(
        items: T[],
        byThread: boolean,
      ): { header?: string; items: T[] }[] => {
        if (!byThread) return [{ items }];
        const by = new Map<string, T[]>();
        for (const it of items) by.set(it.threadId, [...(by.get(it.threadId) ?? []), it]);
        return [...by].map(([t, its]) => ({ header: head(t), items: its }));
      };
      let msgs: Comp[][];
      if (r.kind === 'schedules') {
        const now = this.clock.now();
        msgs = listMessages(
          groupBy(
            r.items.filter((i) => i.status === 'open' || i.status === 'failed'),
            r.byThread,
          ),
          (it) => scheduleSection(it, now),
        );
      } else {
        msgs = listMessages(groupBy(r.items, r.byThread), todoSection);
      }
      if (!msgs.length)
        return void (await this.post(target, { text: r.kind === 'schedules' ? 'Nothing scheduled.' : 'No to-dos.' }));
      for (const components of msgs) await ch.send({ flags: V2, components, allowedMentions: { parse: [] } });
    });
  }

  // ---------- typing ----------
  typing(threadId: string, on: boolean): void {
    const cur = this.typers.get(threadId);
    if (!on) {
      if (cur?.iv !== undefined) this.clock.clearInterval(cur.iv);
      this.typers.delete(threadId);
      return;
    }
    if (cur) return;
    const t: { iv?: unknown } = {};
    this.typers.set(threadId, t);
    this.channel(threadId)
      .then((ch) => {
        if (this.typers.get(threadId) !== t) return; // switched off meanwhile
        const tick = (): void => void ch.sendTyping?.()?.catch(() => {});
        tick();
        t.iv = this.clock.setInterval(tick, this.cfg.typingMs);
      })
      .catch((e) => {
        this.typers.delete(threadId);
        this.log.warn('typing', { id: threadId, detail: msgOf(e) });
      });
  }

  // a thread that is gone or closed: no typing, no open question
  private drop(tid: string): void {
    this.typing(tid, false);
    const pq = this.pq.get(tid);
    if (pq?.cur) this.clock.clearTimeout(pq.cur.timer);
    this.pq.delete(tid);
  }

  // ---------- AskUserQuestion -> poll or numbered text ----------
  ask(threadId: string, q: Question): Promise<void> {
    return this.chain('o' + threadId, async () => {
      this.cancelNow(threadId);
      this.pq.set(threadId, { requestId: q.requestId, qs: q.questions, i: 0, answers: {}, cur: null });
      await this.askCurrent(threadId);
    });
  }

  async cancelAsk(threadId: string): Promise<void> {
    this.cancelNow(threadId);
  }

  private cancelNow(tid: string): void {
    const pq = this.pq.get(tid);
    if (!pq) return;
    if (pq.cur) {
      this.clock.clearTimeout(pq.cur.timer);
      this.endPoll(tid, pq.cur.msg);
    }
    this.pq.delete(tid);
  }

  // A poll Discord refused to close stays open in the channel: log it, never throw (the callers go on).
  private endPoll(tid: string, msg: DMessage | null | undefined): void {
    void msg?.poll?.end().catch((e) => this.log.warn('poll end failed', { id: tid, detail: msgOf(e) }));
  }

  private async askCurrent(tid: string): Promise<void> {
    const pq = this.pq.get(tid);
    if (!pq) return;
    const q = pq.qs[pq.i];
    if (!q) return;
    const ch = await this.channel(tid);
    const uid = this.cfg.userId;
    const allowedMentions = { users: [uid] };
    const cur: Cur = { q, sel: new Set(), msg: null, timer: undefined };
    // post first: a failed send must leave no open question (and no timer) behind
    try {
      if (fitsPoll(q)) cur.msg = await ch.send({ content: `<@${uid}>`, poll: pollData(q), allowedMentions });
      else for (const content of chunk(`<@${uid}> ${textQuestion(q)}`)) await ch.send({ content, allowedMentions }); // a long question is split, never cut
    } catch (e) {
      if (this.pq.get(tid) === pq) this.pq.delete(tid);
      throw e;
    }
    if (this.pq.get(tid) !== pq) return this.endPoll(tid, cur.msg); // cancelled while posting
    pq.cur = cur;
    // nobody answering must not block the turn forever
    cur.timer = this.clock.setTimeout(() => {
      if (pq.cur === cur) void this.answer(tid, q.multiSelect && cur.sel.size ? [...cur.sel] : NO_ANSWER);
    }, this.cfg.questionMs);
  }

  // true = the value was taken as the answer (hub accepted it, or more questions follow)
  private async answer(tid: string, value: string | string[]): Promise<boolean> {
    const pq = this.pq.get(tid);
    if (!pq?.cur || !this.hub) return false;
    const cur = pq.cur;
    this.clock.clearTimeout(cur.timer);
    pq.answers[cur.q.question] = answerValue(value);
    this.endPoll(tid, cur.msg);
    pq.cur = null;
    if (pq.i + 1 < pq.qs.length) {
      pq.i++;
      // outside the chain: askFailed says something, and say() queues on the same chain
      this.chain('o' + tid, () => this.askCurrent(tid))
        .catch((e) => this.askFailed(tid, pq, e))
        .catch((e) => this.log.error('ask', { id: tid, detail: full(e) }));
      return true;
    }
    // keep the question until the hub accepts the answer
    try {
      const ok = await this.hub.answer(tid, pq.requestId, pq.answers);
      if (this.pq.get(tid) === pq) this.pq.delete(tid);
      return ok;
    } catch (e) {
      this.log.error('answer', { id: tid, detail: full(e) });
      if (this.pq.get(tid) === pq && !pq.cur) {
        delete pq.answers[cur.q.question];
        pq.cur = cur; // the next typed reply is parsed as the answer again
        cur.timer = this.clock.setTimeout(() => {
          if (pq.cur === cur) void this.answer(tid, cur.q.multiSelect && cur.sel.size ? [...cur.sel] : NO_ANSWER);
        }, this.cfg.questionMs);
      }
      await this.say(tid, { text: 'Could not deliver your answer, please reply again.' }).catch((e2) =>
        this.log.warn('say failed', { id: tid, detail: msgOf(e2) }),
      );
      return true;
    }
  }

  // A follow-up question could not be posted: deliver what we have so the turn is not stuck.
  private async askFailed(tid: string, pq: Pq, e: unknown): Promise<void> {
    this.log.error('ask', { id: tid, detail: full(e) });
    if (this.pq.get(tid)) return; // a newer question owns the thread
    for (const q of pq.qs.slice(pq.i)) pq.answers[q.question] = '(could not ask)';
    await this.say(tid, { text: 'Could not post the next question; sending your answers so far.' }).catch((e2) =>
      this.log.warn('say failed', { id: tid, detail: msgOf(e2) }),
    );
    try {
      await this.hub?.answer(tid, pq.requestId, pq.answers);
    } catch (e3) {
      this.log.error('answer', { id: tid, detail: full(e3) });
    }
  }

  private pqFor(messageId: string | undefined): [string, Pq] | [] {
    for (const [tid, pq] of this.pq) if (messageId && pq.cur?.msg?.id === messageId) return [tid, pq];
    return [];
  }

  private vote(a: DPollAnswer, userId: string, add: boolean): void {
    if (userId !== this.cfg.userId) return;
    const [tid, pq] = this.pqFor(a.poll?.messageId);
    if (!tid || !pq?.cur || a.text == null) return;
    if (pq.cur.q.multiSelect) {
      pq.cur.sel[add ? 'add' : 'delete'](a.text); // finished by a typed reply or the poll's end
      return;
    }
    if (add) void this.answer(tid, a.text);
  }

  // poll end arrives as messageUpdate with poll.resultsFinalized (field exists in discord.js 14.28.1 Poll.js)
  private pollEnded(n: DMessage & { poll?: { resultsFinalized?: boolean } | null }): void {
    if (!n?.poll?.resultsFinalized) return;
    const [tid, pq] = this.pqFor(n.id);
    if (tid && pq?.cur) void this.answer(tid, pq.cur.q.multiSelect && pq.cur.sel.size ? [...pq.cur.sel] : POLL_NO_VOTE);
  }

  // ---------- buttons ----------
  private interaction(i: DInteraction): void {
    if (!i.isButton?.() || i.user?.id !== this.cfg.userId) return; // buttons work for the owner only
    const id = i.customId ?? '';
    const hub = this.hub;
    const run = (fn: () => Promise<void>): void =>
      void this.chain('b' + (i.message?.id ?? i.id), fn).catch((e) => this.log.error('button', { detail: full(e) }));
    if (id.startsWith('signin-deny:')) {
      run(async () => {
        await i.deferUpdate();
        await this.auth?.resolve(id.slice('signin-deny:'.length), { deny: true });
      });
    } else if (id.startsWith('signin:')) {
      const rest = id.slice('signin:'.length);
      const k = rest.lastIndexOf(':');
      if (k < 1) return;
      run(async () => {
        await i.deferUpdate();
        await this.auth?.resolve(rest.slice(0, k), { code: rest.slice(k + 1) });
      });
    } else if (
      hub &&
      (id.startsWith(SCHED_PREFIX) || id.startsWith(SCHED_RETRY_PREFIX) || id.startsWith(TODO_PREFIX))
    ) {
      const retry = id.startsWith(SCHED_RETRY_PREFIX);
      const sched = retry || id.startsWith(SCHED_PREFIX);
      const n = Number(id.slice((retry ? SCHED_RETRY_PREFIX : sched ? SCHED_PREFIX : TODO_PREFIX).length));
      if (!Number.isInteger(n)) return;
      run(async () => {
        if (retry) hub.restoreSchedule(n);
        else if (sched) hub.cancelSchedule(n);
        else hub.setTodoDone(n, true);
        // the message is rebuilt without the pressed item (and any header left empty)
        const comps = (i.message?.components ?? []).map(
          (c) => (c as { toJSON?: () => Comp }).toJSON?.() ?? (c as Comp),
        );
        const left = pruneList(comps, (x) => x !== n);
        await i.update({ flags: V2, components: left ?? [textBlock('Nothing left in this list.')] });
      });
    }
  }

  // ---------- AuthNotifier ----------
  async postRequest(r: SignInRequest): Promise<string> {
    const ch = await this.channel('main');
    const uid = this.cfg.userId;
    const buttons = r.codes.map((code) => ({ type: 2, style: 1, label: code, custom_id: `signin:${r.id}:${code}` }));
    buttons.push({ type: 2, style: 4, label: 'Deny', custom_id: `signin-deny:${r.id}` });
    const m = await ch.send({
      content: `<@${uid}> Board sign-in request from ${plain(r.source, 60)} (${uaLabel(r.userAgent)}, unverified), expires <t:${Math.floor(r.expiresAt / 1000)}:R>. Pick the code shown on the board, or Deny.`,
      components: [{ type: 1, components: buttons }],
      allowedMentions: { users: [uid] },
    });
    return m.id;
  }

  async deleteRequest(ref: string): Promise<void> {
    try {
      await (await this.channel('main')).messages?.delete(ref);
    } catch (e) {
      if (!isGone(e)) this.log.warn('delete request', { detail: msgOf(e) });
    }
  }

  notify(text: string): Promise<void> {
    return this.say('main', { text, mention: true });
  }
}

// In-memory RunnerPort for tests and for the hub's dev mode. No processes, no network. testkit/, not test/: `node --test test/**` must not run it.
import { recordingLogger } from './recording-logger.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hub } from '../src/service/hub.ts';
import type { HubOptions } from '../src/service/hub.ts';
import { RunnerError } from '../src/service/types.ts';
import type {
  ChatPort,
  CommandResult,
  HubSettings,
  Question,
  RunnerEvent,
  RunnerPort,
  RunnerSession,
} from '../src/service/types.ts';

export type FakeOp =
  'health' | 'listSessions' | 'putSession' | 'send' | 'answer' | 'interrupt' | 'stop' | 'remove' | 'events';
/** An event without the fields emit() assigns. */
export type PartialEvent = { key: string; seq?: number; t?: string } & (
  | { type: 'session.updated'; session: RunnerSession }
  | { type: 'message.accepted'; messageId?: string }
  | { type: 'assistant.text'; text: string; final: boolean }
  | { type: 'assistant.file'; path: string }
  | { type: 'file.refused'; reason: string }
  | { type: 'question.asked'; question: Question }
  | { type: 'question.cleared'; requestId: string; answered: boolean }
  | { type: 'turn.finished'; result: 'success' | 'error' | 'interrupted'; costUsd?: number; contextPercent?: number }
  | { type: 'limit.reached'; resetsAt?: string }
  | { type: 'session.error'; code: string; logRef: string }
);

export class FakeRunner implements RunnerPort {
  sessions = new Map<string, RunnerSession>();
  sent: { key: string; text: string; attachments?: string[] }[] = [];
  puts: { key: string; body: { model: string; cwd: string; appendSystemPrompt?: string; sessionId?: string } }[] = [];
  answers: { key: string; requestId: string; answers: Record<string, string> }[] = [];
  interrupts: string[] = [];
  stops: string[] = [];
  removed: string[] = [];
  healthy = true;
  /** true: send() is answered with assistant.text(final) + turn.finished, so dev mode is alive. */
  autoReply = false;
  /** When set, send() waits for it after the session check (lets a test act during the await). */
  sendGate?: Promise<void>;
  /** The `since` of the latest events() call (undefined = none given); `streams` counts calls. */
  connectedSince: number | undefined = undefined;
  streams = 0;
  seq = 0;
  buffer: RunnerEvent[] = [];
  bufferMax: number;
  now: () => number;
  private listeners = new Set<(e: RunnerEvent) => void>();
  private closers = new Set<() => void>();
  private failures: { op: FakeOp; status: number }[] = [];
  private replies = new Map<string, string>();
  private n = 0;

  constructor(o: { bufferMax?: number; now?: () => number } = {}) {
    this.bufferMax = o.bufferMax ?? 1000;
    this.now = o.now ?? Date.now;
  }

  /** The next call of `op` rejects with RunnerError(status) once. */
  failNext(op: FakeOp, status: number): void {
    this.failures.push({ op, status });
  }
  private check(op: FakeOp): void {
    const i = this.failures.findIndex((f) => f.op === op);
    if (i < 0) return;
    const [f] = this.failures.splice(i, 1);
    throw new RunnerError(f!.status, `fake ${op} failed`);
  }

  emit(p: PartialEvent): RunnerEvent {
    const e = { ...p, seq: p.seq ?? ++this.seq, t: p.t ?? new Date(this.now()).toISOString() } as RunnerEvent;
    this.seq = Math.max(this.seq, e.seq);
    this.buffer.push(e);
    if (this.buffer.length > this.bufferMax) this.buffer.splice(0, this.buffer.length - this.bufferMax);
    for (const l of [...this.listeners]) l(e);
    return e;
  }

  /** Ends every open events() stream normally (the hub then reconnects). */
  closeStream(): void {
    for (const c of [...this.closers]) c();
  }

  /** Makes the next send() to `key` answer with this text (autoReply must be on). */
  demoReply(key: string, text: string): void {
    this.replies.set(key, text);
  }

  async health(): Promise<boolean> {
    this.check('health');
    return this.healthy;
  }

  async listSessions(): Promise<RunnerSession[]> {
    this.check('listSessions');
    return [...this.sessions.values()].map((s) => ({ ...s }));
  }

  private update(key: string, patch: Partial<RunnerSession>): RunnerSession {
    const s = this.sessions.get(key);
    if (!s) throw new RunnerError(404, 'no such session');
    Object.assign(s, patch, { lastActivityAt: new Date(this.now()).toISOString() });
    this.emit({ type: 'session.updated', key, session: { ...s } });
    return s;
  }

  async putSession(
    key: string,
    body: { model: string; cwd: string; appendSystemPrompt?: string; sessionId?: string },
  ): Promise<RunnerSession> {
    this.check('putSession');
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(key)) throw new RunnerError(400, 'invalid key');
    this.puts.push({ key, body });
    const old = this.sessions.get(key);
    if (old) {
      old.model = body.model;
      old.cwd = body.cwd;
    } else {
      this.sessions.set(key, {
        key,
        sessionId: body.sessionId ?? `00000000-0000-4000-8000-${String(++this.n).padStart(12, '0')}`,
        state: 'stopped',
        question: null,
        model: body.model,
        cwd: body.cwd,
        live: false,
        background: 0,
        lastUserMessageAt: null,
        lastActivityAt: null,
        contextPercent: null,
        queued: 0,
      });
    }
    return { ...this.update(key, {}) };
  }

  async send(key: string, text: string, attachments?: string[]): Promise<void> {
    this.check('send');
    if (!this.sessions.has(key)) throw new RunnerError(404, 'no such session');
    if (this.sendGate) await this.sendGate;
    this.sent.push({ key, text, ...(attachments?.length ? { attachments } : {}) });
    this.update(key, { state: 'running', live: true, lastUserMessageAt: new Date(this.now()).toISOString() });
    this.emit({ type: 'message.accepted', key });
    if (!this.autoReply) return;
    const reply = this.replies.get(key) ?? `echo: ${text.slice(0, 200)}`;
    this.replies.delete(key);
    queueMicrotask(() => {
      if (!this.sessions.has(key)) return;
      this.emit({ type: 'assistant.text', key, text: reply, final: true });
      this.emit({ type: 'turn.finished', key, result: 'success' });
      this.update(key, { state: 'stopped' });
    });
  }

  async answer(key: string, requestId: string, answers: Record<string, string>): Promise<void> {
    this.check('answer');
    const s = this.sessions.get(key);
    if (!s?.question || s.question.requestId !== requestId) throw new RunnerError(409, 'no such open question');
    this.answers.push({ key, requestId, answers });
    this.update(key, { question: null });
    this.emit({ type: 'question.cleared', key, requestId, answered: true });
  }

  async interrupt(key: string): Promise<void> {
    this.check('interrupt');
    const s = this.sessions.get(key);
    if (!s) throw new RunnerError(404, 'no such session');
    if (s.state !== 'running') throw new RunnerError(409, 'no turn running');
    this.interrupts.push(key);
    this.emit({ type: 'turn.finished', key, result: 'interrupted' });
    this.update(key, { state: 'stopped', question: null });
  }

  async stop(key: string): Promise<void> {
    this.check('stop');
    if (!this.sessions.has(key)) throw new RunnerError(404, 'no such session');
    this.stops.push(key);
    this.update(key, { state: 'stopped', live: false, question: null });
  }

  async remove(key: string): Promise<void> {
    this.check('remove');
    this.removed.push(key);
    this.sessions.delete(key);
  }

  async events(
    since: number | undefined,
    onEvent: (e: RunnerEvent) => void,
    signal: AbortSignal,
    onOpen?: () => void,
  ): Promise<void> {
    this.check('events');
    const first = this.buffer[0]?.seq;
    if (since !== undefined && first !== undefined && since < first - 1)
      throw new RunnerError(410, 'replay buffer too old');
    this.connectedSince = since;
    this.streams++;
    onOpen?.();
    if (since !== undefined) for (const e of this.buffer) if (e.seq > since) onEvent(e); // no `since` = live events only
    if (signal.aborted) return;
    await new Promise<void>((resolve) => {
      const done = (): void => {
        this.listeners.delete(onEvent);
        this.closers.delete(done);
        signal.removeEventListener('abort', done);
        resolve();
      };
      this.listeners.add(onEvent);
      this.closers.add(done);
      signal.addEventListener('abort', done);
    });
  }
}

// ---------- other fakes the hub tests (and dev mode) need ----------
/** Manual clock: timers run only when advance() moves time over them. */
export class FakeClock {
  t: number;
  private timers: { at: number; fn: () => void; id: number }[] = [];
  private n = 0;
  constructor(start = Date.UTC(2026, 11, 12, 15, 0, 0)) {
    this.t = start;
  }
  now = (): number => this.t;
  setTimeout = ((fn: () => void, ms = 0) => {
    const id = ++this.n;
    this.timers.push({ at: this.t + Math.max(0, ms), fn, id });
    return { id, unref() {}, ref() {} };
  }) as unknown as typeof setTimeout;
  clearTimeout = ((h: { id: number } | undefined) => {
    this.timers = this.timers.filter((x) => x.id !== h?.id);
  }) as unknown as typeof clearTimeout;
  get pending(): number {
    return this.timers.length;
  }
  /** Moves time forward, firing timers that fall due (in order, including ones they arm). */
  advance(ms: number): void {
    const end = this.t + ms;
    for (;;) {
      const next = this.timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!next) break;
      this.timers = this.timers.filter((x) => x !== next);
      this.t = Math.max(this.t, next.at);
      next.fn();
    }
    this.t = end;
  }
}

/** Records everything the hub does to Discord. */
export class FakeChat implements ChatPort {
  threads: { id: string; title: string }[] = [];
  said: { target: string; text: string; files?: string[]; mention?: boolean; skip?: number }[] = [];
  statuses: { threadId: string; name: string; asking: boolean; scheduled: boolean }[] = [];
  archived: string[] = [];
  asks: { threadId: string; q: Question }[] = [];
  cancelled: string[] = [];
  typings: { threadId: string; on: boolean }[] = [];
  results: { target: string; r: CommandResult }[] = [];
  /** The next say() rejects with this (once); failSayFiles: every say() that carries files rejects. */
  failSay: Error | null = null;
  failSayFiles: Error | null = null;
  /** Every say() rejects with this until cleared. */
  failSayAll: Error | null = null;
  /** The next say() delivers this many chunks, then rejects with `sent` set (once). */
  failSayAfter: number | null = null;
  failCreate: Error | null = null;
  /** The next setThreadStatus() rejects with this (once). */
  failStatus: Error | null = null;
  private n = 100;
  async createThread(title: string): Promise<string> {
    if (this.failCreate) throw this.failCreate;
    const id = String(++this.n);
    this.threads.push({ id, title });
    return id;
  }
  async setThreadStatus(threadId: string, s: { name: string; asking: boolean; scheduled: boolean }): Promise<void> {
    if (this.failStatus) {
      const e = this.failStatus;
      this.failStatus = null;
      throw e;
    }
    this.statuses.push({ threadId, ...s });
  }
  async archiveThread(threadId: string): Promise<void> {
    this.archived.push(threadId);
  }
  async say(target: string, msg: { text: string; files?: string[]; mention?: boolean; skip?: number }): Promise<void> {
    if (this.failSayAll) throw this.failSayAll;
    if (this.failSayAfter !== null) {
      const sent = this.failSayAfter;
      this.failSayAfter = null;
      throw Object.assign(new Error('partial'), { sent });
    }
    if (this.failSay) {
      const e = this.failSay;
      this.failSay = null;
      throw e;
    }
    if (this.failSayFiles && msg.files?.length) throw this.failSayFiles;
    this.said.push({ target, ...msg });
  }
  async ask(threadId: string, q: Question): Promise<void> {
    this.asks.push({ threadId, q });
  }
  async cancelAsk(threadId: string): Promise<void> {
    this.cancelled.push(threadId);
  }
  typing(threadId: string, on: boolean): void {
    this.typings.push({ threadId, on });
  }
  async sayResult(target: string, r: CommandResult): Promise<void> {
    this.results.push({ target, r });
  }
  texts(target?: string): string[] {
    return this.said.filter((s) => target === undefined || s.target === target).map((s) => s.text);
  }
}

// ---------- a ready-made hub on fakes (tests and dev mode) ----------
export interface Harness {
  hub: Hub;
  runner: FakeRunner;
  chat: FakeChat;
  clock: FakeClock;
  settings: HubSettings;
  dir: string;
  logs: unknown[][];
  /** Creates a thread with `!new` from main and returns its id. */
  thread(title?: string): Promise<string>;
  /** Lets queued promise callbacks and event handlers finish. */
  settle(): Promise<void>;
  cleanup(): Promise<void>;
}

export function makeHub(o: { settings?: Partial<HubSettings>; hub?: Partial<HubOptions>; dir?: string } = {}): Harness {
  process.env['HUB_SKIP_ACL'] = '1';
  const dir = o.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'hub-'));
  const src = path.join(dir, 'src');
  fs.mkdirSync(path.join(src, 'proj-a'), { recursive: true });
  fs.mkdirSync(path.join(src, '_claude', 'templates'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'home', '.claude'), { recursive: true });
  const boot = path.join(src, '_claude', 'templates', 'SESSION-BOOT.md');
  if (!fs.existsSync(boot)) fs.writeFileSync(boot, 'BOOT RULE ONE: be brief.');
  const settings: HubSettings = {
    board: { host: '127.0.0.1', port: 0 },
    runner: { url: 'http://127.0.0.1:1' },
    transcribeCommand: ['true', '{file}'],
    quarantineRoot: path.join(dir, 'quarantine'),
    sourceRoot: src,
    fileRoots: [src],
    stateDir: path.join(dir, 'state'),
    maxLiveSessions: 3,
    githubUser: 'owner',
    agentUser: 'agent',
    prOwners: ['owner', 'agent'],
    ...o.settings,
  };
  const runner = new FakeRunner();
  const chat = new FakeChat();
  const clock = new FakeClock();
  const logs: unknown[][] = [];
  const hub = new Hub({
    runner,
    chat,
    settings,
    clock,
    log: recordingLogger(logs),
    ...o.hub,
    deps: { homeDir: path.join(dir, 'home'), ...o.hub?.deps },
  });
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    await hub.idle();
  };
  return {
    hub,
    runner,
    chat,
    clock,
    settings,
    dir,
    logs,
    settle,
    async thread(title = 'work') {
      const r = await hub.incoming({ threadId: 'main', text: `!new ${title}`, origin: 'discord' });
      const m = /<#(\d+)>/.exec(r.kind === 'text' ? r.text : '');
      if (!m) throw new Error(`no thread created: ${JSON.stringify(r)}`);
      return m[1]!;
    },
    async cleanup() {
      await hub.stop();
      if (!o.dir) fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

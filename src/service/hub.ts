// The state and command service: owns threads, schedules, to-dos and the board model; drives the runner and the chat port.
// Everything else (Discord adapter, web server, main) is a client of this class. See docs/architecture/design.md sections 2, 6, 7, 8, 12, 13.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipFile, issueDropToken, putToDrop } from '../drop/client.ts';
import { MAX_REQUEST_BYTES, denyList, hubGzDir, validate } from '../discord/files.ts';
import { fmtAgo } from '../util/countdown.ts';
import { makeLogGate } from '../util/log-dedupe.ts';
import { nullLogger } from '../util/logger.ts';
import type { Logger } from '../util/logger.ts';
import { ensureOwnerOnlyDir } from '../util/store.ts';
import { FolderMap } from '../util/folder-name.ts';
import { fmtDue, parseWhen } from '../util/when.ts';
import { HELP, parse } from './commands.ts';
import type { Parsed } from './commands.ts';
import * as media from './media.ts';
import type { PrFeed, RawPr } from './prs.ts';
import * as review from './review.ts';
import * as rules from './rules.ts';
import { Schedules } from './schedules.ts';
import { HubStore, realClock, stripIcons } from './state.ts';
import type { Clock, ThreadMeta } from './state.ts';
import { defaultReviewScriptsDir } from '../config.ts';
import { Todos } from './todos.ts';
import { RunnerError, VoiceError } from './types.ts';
import { full } from '../util/errors.ts';
import type {
  AuthPort,
  BoardSession,
  BoardState,
  ChatMessage,
  ChatPort,
  CommandResult,
  HubApi,
  HubEvent,
  HubSettings,
  Incoming,
  PrCard,
  Quota,
  RunnerEvent,
  RunnerPort,
  RunnerSession,
  ScheduleItem,
  ThreadState,
} from './types.ts';

// The runner reports stopped for both an idle live process and no process; the board and Discord show them apart.
const threadState = (s: RunnerSession | undefined): ThreadState =>
  !s ? 'stopped' : s.state === 'stopped' && s.live ? 'idle' : s.state;

const MAX_MERGE_TRIES = 10;
export const DISCORD_FILE_LIMIT = 20 * 1024 * 1024; // per attachment; larger files go to the drop (docs/architecture/design.md section 13)
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024; // composer files through the hub; larger ones use the drop directly
export const DEFAULT_MODEL = 'sonnet';
export const MAIN_HINT = 'Start a thread with !new <title> (or !new <title> in <folder>). !help lists the commands.';
const MAIN_COMMANDS = new Set([
  'new',
  'review',
  'rule',
  'sessions',
  'prs',
  'help',
  'todo',
  'remind',
  'schedules',
  'cancel',
  'signin',
  'signout-all',
]);
// What the board may issue. signin and signout-all are owner-only out-of-band commands: Discord only.
const WEB_COMMANDS = new Set([
  'error',
  'help',
  'new',
  'rule',
  'review',
  'sessions',
  'prs',
  'todo',
  'in',
  'at',
  'remind',
  'schedules',
  'cancel',
  'stop',
  'model',
  'close',
  'dump',
  'pause',
  'resume',
  'peek',
  'discard',
]);
const MAX_UPLOAD_HANDLES = 2000;
const UPLOAD_MAX_AGE_MS = 30 * 24 * 3600_000;
const STATE_RETENTION_MS = 30 * 24 * 3600_000; // closed thread records, unused rules snapshots

// Ported from the router's dump.js; machine paths and accounts are filled in from the settings by dumpPrompt().
export const DUMP_PROMPT = `The owner sent !dump: persist all context from this thread now so it can be closed. Act, do not ask. Steps:
1. Run the dump skill.
2. Record non-obvious facts, decisions and gotchas in the shared memory repo: {memory} add "<title>" "<body>" -Kind <fact|decision|gotcha|preference>, then run {memory} sync (commits all notes and pushes them to the memory remote; report if it says FAILED).
3. Update .agent/NEXT.md and STATUS.md of every project you touched so a fresh session can resume.
4. If knowledgebase or standards ({source}/knowledgebase, {source}/standards) gained changes: check {registry} list, commit on branch claude/dump-<thread-topic>-<yyyymmdd> (use the commit skill), push to your fork remote, and open a PR against the upstream default branch with: gh pr create{reviewer}. If the reviewer request is refused, say so. Never push to the upstream origin.
5. Reply in at most 3 lines: "Persisted: <what> | PRs: <urls or none>". Nothing to persist = say so.`;

/**
 * The dump prompt for these settings: an explicit memoryScript/registryScript wins, else the conventional
 * <sourceRoot>/memory/scripts/memory.ps1 and <sourceRoot>/_claude/tools/registry.ps1. githubUser becomes the PR reviewer.
 * Backslashes become slashes.
 */
export function dumpPrompt(
  o: { memoryScript?: string; registryScript?: string; sourceRoot?: string; githubUser?: string } = {},
): string {
  const fwd = (p: string): string => p.replaceAll('\\', '/');
  const src = fwd(o.sourceRoot ?? path.join(os.homedir(), 'source'));
  return DUMP_PROMPT.replaceAll('{memory}', fwd(o.memoryScript ?? `${src}/memory/scripts/memory.ps1`))
    .replaceAll('{registry}', fwd(o.registryScript ?? `${src}/_claude/tools/registry.ps1`))
    .replaceAll('{source}', src)
    .replaceAll('{reviewer}', o.githubUser ? ` --reviewer ${o.githubUser}` : '');
}

const fileHint = (roots: string[]): string =>
  'File sharing: to send the user a screenshot or file, put a line `[[file:<absolute path>]]` in your final reply (one line per file, max 10). ' +
  `Allowed: png jpg gif webp mp4 txt md log csv json pdf zip, only inside the attachable folders (default <stateDir>/out): ${roots.join(', ')}. Files elsewhere (the source root, the temp folder) are refused. ` +
  'The line is removed from the message and the file is attached; ' +
  'a file over 20 MiB is stored in your thread out folder in the drop instead and the message says where.';

export interface HubOptions {
  runner: RunnerPort;
  chat: ChatPort;
  settings: HubSettings;
  prFeed?: PrFeed | null;
  quota?: () => Quota | null;
  auth?: AuthPort;
  clock?: Clock;
  log?: Logger;
  dropSecret?: Buffer;
  configDir?: string; // the resolved config dir (its secrets.env is never attached)
  deps?: {
    transcribe?: (file: string) => Promise<string>;
    checkout?: typeof review.checkout;
    putToDrop?: typeof putToDrop;
    rulesFiles?: rules.RulesConfig;
    homeDir?: string;
    sayRetryMs?: number; // base backoff between tries of a failed final post (default 1000)
    stopWaitMs?: number; // bound on waiting for background jobs at shutdown (default 8000)
    dropHealth?: () => Promise<boolean>;
    reviewScriptsDir?: string; // where pack-findings.ps1 lives (the review delivery message points the session at it)
  };
}

const short = (e: unknown): string =>
  String((e as Error)?.message ?? e)
    .split('\n')[0]!
    .slice(0, 200);

const text = (t: string): CommandResult => ({ kind: 'text', text: t });
const failed = (t: string): CommandResult => ({ kind: 'text', text: t, failed: true });
const NONE: CommandResult = { kind: 'none' };
const goneError = (e: unknown): boolean => {
  const x = e as { status?: unknown; code?: unknown } | null;
  return x?.status === 404 || x?.code === 10003 || x?.code === '10003';
};
const safeText = (s: unknown, max = 80): string =>
  String(s ?? '')
    .replace(/[^\x20-\x7e]/g, '?')
    .slice(0, max);
const hm = (t: number): string =>
  new Date(t).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' });
const plural = (n: number, w: string): string => `${n} ${w}${n === 1 ? '' : 's'}`;

const MARK = /^[ \t]*\[\[file:\s*(.+?)\s*\]\][ \t]*$/gim;
/** Removes `[[file:<path>]]` lines from a reply and returns the requested paths. */
export function extractFiles(t: string): { text: string; requested: string[] } {
  const requested: string[] = [];
  const out = String(t)
    .replace(MARK, (_m, p: string) => {
      requested.push(p.replace(/^["']|["']$/g, ''));
      return '';
    })
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { text: out, requested };
}

const PR_URL = /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)/g;
const POSTER_REL = 'skills/review/scripts/post-review.py';

export class Hub implements HubApi {
  private runner: RunnerPort;
  private chat: ChatPort;
  private settings: HubSettings;
  private configDir: string | undefined;
  private prFeed: PrFeed | null;
  private quotaFn: () => Quota | null;
  private auth: AuthPort | null;
  private clock: Clock;
  private log: Logger;
  private logGate: (key: string) => boolean;
  private dropSecret: Buffer | undefined;
  private deps: NonNullable<HubOptions['deps']>;
  private rulesCfg: rules.RulesConfig;
  private store: HubStore;
  private folders: FolderMap;
  private schedules!: Schedules;
  private todos!: Todos;
  private mirror = new Map<string, RunnerSession>();
  private subs = new Set<(e: HubEvent) => void>();
  private shown = new Map<string, string>();
  private chains = new Map<string, Promise<void>>();
  private bg = new Set<Promise<unknown>>();
  private mergeFails = new Map<string, number>(); // `${repo}#${n}@${head}` -> failed merge instructions so far
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private pendingFinals = new Map<string, { text: string; mention: boolean; skip?: number }[]>(); // final replies Discord refused (persisted in hub.json)
  private inflight = new Set<number>(); // event seqs whose handler has not finished
  private maxSeq = -1;
  private turnFiles = new Map<string, string[]>();
  private ackPending = new Set<string>();
  private uploads = new Map<string, string>(); // opaque handle -> saved path; only these may be attached from the board
  private needPut = new Set<string>();
  private voiceLimit: media.RateLimit;
  private tracked: Clock;
  private publishQueued = false;
  private msgN = 0;
  private discordUp = false;
  private reposting = false;
  private runnerUp = false;
  private dropUp: boolean | null = null;
  private rulesSeen = '';
  private lastRules: rules.RulesSnapshot | undefined; // last snapshot taken: stands in for a file that cannot be read now
  private started = false;
  private stopped = false;
  private stopAc = new AbortController(); // aborted by stop(): sleeps resolve so handlers fall through
  private abort: AbortController | null = null;

  constructor(o: HubOptions) {
    this.runner = o.runner;
    this.chat = o.chat;
    this.settings = o.settings;
    this.configDir = o.configDir;
    this.prFeed = o.prFeed ?? null;
    this.quotaFn = o.quota ?? (() => null);
    this.auth = o.auth ?? null;
    this.clock = o.clock ?? realClock;
    this.log = o.log ?? nullLogger;
    this.logGate = makeLogGate(() => this.clock.now());
    this.dropSecret = o.dropSecret;
    this.deps = o.deps ?? {};
    this.rulesCfg =
      this.deps.rulesFiles ?? rules.defaultRulesConfig(this.settings.sourceRoot, this.deps.homeDir ?? os.homedir());
    // every timer of the hub goes through here so stop() can clear them all (the Schedules class included)
    this.tracked = {
      now: () => this.clock.now(),
      setTimeout: ((fn: () => void, ms?: number) => {
        const h = this.clock.setTimeout(() => {
          this.timers.delete(h);
          fn();
        }, ms);
        (h as { unref?: () => void }).unref?.();
        this.timers.add(h);
        return h;
      }) as typeof setTimeout,
      clearTimeout: ((h: ReturnType<typeof setTimeout>) => {
        this.timers.delete(h);
        this.clock.clearTimeout(h);
      }) as typeof clearTimeout,
    };
    this.voiceLimit = new media.RateLimit(6, 10 * 60_000, () => this.clock.now());
    this.store = new HubStore({ dir: this.settings.stateDir, clock: this.tracked, log: this.log });
    this.store.load();
    for (const [id, q] of Object.entries(this.store.state.pendingFinals)) this.pendingFinals.set(id, q);
    const st = this.store.state;
    this.folders = new FolderMap(st.folders);
    this.schedules = new Schedules({
      items: st.schedules.items,
      nextId: st.schedules.nextId,
      fire: (it, late) => this.fireScheduled(it, late),
      ready: (it) => (it.kind === 'remind' ? this.discordUp : this.runnerUp),
      onGiveUp: (it) => this.scheduleFailed(it),
      log: this.log,
      onChange: (tid) => {
        this.publish();
        this.syncStatus(tid); // the ⏰ marker on the Discord title
      },
      save: (d) => {
        st.schedules = d;
        this.store.save();
      },
      clock: this.tracked,
    });
    this.todos = new Todos({
      items: st.todos.items,
      nextId: st.todos.nextId,
      save: (d) => {
        st.todos = d;
        this.store.save();
      },
      now: () => this.clock.now(),
      onChange: () => this.publish(),
    });
  }

  setAuth(auth: AuthPort | null): void {
    this.auth = auth;
  }
  setDiscordUp(up: boolean): void {
    if (this.discordUp === up) return;
    this.healthEdge('discord', up);
    this.discordUp = up;
    if (up) this.track(this.repostFinals());
    if (up) this.track(this.schedules.tick()); // items that waited for Discord
    this.publish();
  }

  // ---------- lifecycle ----------
  /** Deletes a review checkout, but only a direct child of quarantineRoot named hub-review-*; anything else is left alone. */
  private rmReviewCheckout(cwd: string | undefined): void {
    if (!cwd) return;
    const p = path.resolve(cwd);
    const root = path.resolve(this.settings.quarantineRoot);
    const n = (x: string): string => (process.platform === 'win32' ? x.toLowerCase() : x);
    if (n(path.dirname(p)) !== n(root) || !path.basename(p).startsWith('hub-review-')) return;
    try {
      fs.rmSync(p, { recursive: true, force: true });
    } catch (e) {
      this.log.error('review checkout cleanup', { detail: full(e) });
    }
  }

  /**
   * hub-* directories (uploads, review checkouts, Discord attachments) directly under quarantineRoot: one untouched for
   * UPLOAD_MAX_AGE_MS is removed; in a newer one (an upload folder in use) the entries older than that are removed. A directory
   * that is the working folder of an open thread (a review checkout) is never touched.
   */
  private pruneUploads(): void {
    const norm = (x: string): string =>
      process.platform === 'win32' ? path.resolve(x).toLowerCase() : path.resolve(x);
    const busy = Object.values(this.store.state.threads)
      .filter((m) => !m.closed && m.cwd)
      .map((m) => norm(m.cwd));
    try {
      const root = this.settings.quarantineRoot;
      const cutoff = Date.now() - UPLOAD_MAX_AGE_MS;
      for (const d of fs.readdirSync(root)) {
        if (!d.startsWith('hub-')) continue;
        const p = path.join(root, d);
        try {
          const st = fs.statSync(p);
          if (!st.isDirectory()) continue;
          const me = norm(p);
          if (busy.some((c) => c === me || c.startsWith(me + path.sep))) continue;
          if (st.mtimeMs < cutoff) {
            fs.rmSync(p, { recursive: true, force: true });
            continue;
          }
          for (const f of fs.readdirSync(p)) {
            const fp = path.join(p, f);
            if (fs.statSync(fp).mtimeMs < cutoff) fs.rmSync(fp, { recursive: true, force: true });
          }
        } catch (e) {
          this.log.error('upload cleanup', { id: d, detail: full(e) });
        }
      }
    } catch {
      // no quarantine root yet: nothing to clean
    }
  }

  /** Drops closed thread records a month after they closed (older records without a date start their month now) and old rules snapshots no open thread uses. */
  private pruneState(): void {
    const now = this.clock.now();
    const threads = this.store.state.threads;
    for (const [id, m] of Object.entries(threads)) {
      if (!m.closed) continue;
      m.closedAt ??= now;
      if (now - m.closedAt > STATE_RETENTION_MS) delete threads[id];
    }
    const keep = new Set<string>([this.curRules().hash]);
    for (const m of Object.values(threads)) if (!m.closed && m.rulesHash) keep.add(m.rulesHash);
    rules.prune(this.settings.stateDir, keep, STATE_RETENTION_MS, now);
    this.store.save();
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.stopped = false;
    this.rulesSeen = this.curRules().hash;
    this.pruneUploads();
    this.pruneState();
    await this.safe('health', async () => {
      const up = await this.runner.health();
      if (up !== this.runnerUp) this.healthEdge('runner', up);
      this.runnerUp = up;
    });
    await this.relist();
    this.schedules.start();
    void this.streamLoop();
    this.every(30_000, async () => {
      await this.safe('health', async () => {
        const up = await this.runner.health();
        if (up !== this.runnerUp) {
          this.healthEdge('runner', up);
          this.runnerUp = up;
          this.publish();
        }
      });
      await this.safe('rules', () => this.checkRules());
    });
    this.every(60_000, async () => {
      await this.pollPrs();
      await this.checkDrop();
      if (this.discordUp) await this.repostFinals(); // finals refused earlier, retried while Discord stays up
      this.publish(); // quota and countdowns change without any event
    });
    this.track(this.pollPrs());
    this.track(this.checkDrop());
    this.publish();
  }

  /** stop(): shuts the hub down. stop(threadId): interrupts that thread's running turn (HubApi). */
  async stop(threadId?: string): Promise<void> {
    if (threadId !== undefined) return this.interrupt(threadId);
    this.stopped = true;
    this.started = false;
    this.abort?.abort();
    this.stopAc.abort();
    for (const h of [...this.timers]) this.clock.clearTimeout(h);
    this.timers.clear();
    this.store.flush(); // state is safe on disk before we wait on anything that may hang
    let t: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((r) => {
      t = setTimeout(r, this.deps.stopWaitMs ?? 8000);
      t.unref?.();
    });
    try {
      await Promise.race([this.idle(), timeout]);
    } finally {
      clearTimeout(t);
      this.store.stop();
    }
  }

  /** Resolves when every queued event handler and background job (voice transcription, polls) has finished. For tests and shutdown. */
  async idle(): Promise<void> {
    for (let i = 0; i < 50 && (this.chains.size || this.bg.size); i++)
      await Promise.all([...this.chains.values(), ...this.bg]);
  }

  /** Sleep that ends early (resolves) when the hub stops; callers re-check this.stopped. */
  private sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const sig = this.stopAc.signal;
      if (sig.aborted) return resolve();
      const done = () => {
        this.tracked.clearTimeout(h);
        sig.removeEventListener('abort', done);
        resolve();
      };
      const h = this.tracked.setTimeout(done, ms);
      sig.addEventListener('abort', done, { once: true });
    });
  }

  /** One timestamped line per runner/drop/discord up/down transition (the reason for a failure is logged where it happens). */
  private healthEdge(what: 'runner' | 'drop' | 'discord', up: boolean): void {
    if (up) this.log.info(`${what} up`);
    else this.log.warn(`${what} down`);
  }

  private track<T>(p: Promise<T>): void {
    const q = p.catch((e) => this.log.error('background', { detail: full(e) })).finally(() => this.bg.delete(q));
    this.bg.add(q);
  }

  private every(ms: number, fn: () => Promise<void>): void {
    const arm = (): void => {
      if (this.stopped) return;
      this.tracked.setTimeout(() => {
        void fn()
          .catch((e) => this.log.error('timer', { detail: full(e) }))
          .finally(arm);
      }, ms);
    };
    arm();
  }

  /** Logs a failure that can repeat on every tick, event or poll at most once a minute per `what` and id. */
  private logOnce(what: string, detail: unknown, id?: string): void {
    if (this.logGate(`${what}|${id ?? ''}`)) this.log.error(what, { ...(id === undefined ? {} : { id }), detail });
  }

  private async safe<T>(what: string, fn: () => Promise<T> | T): Promise<T | undefined> {
    try {
      return await fn();
    } catch (e) {
      this.logOnce(what, full(e));
      return undefined;
    }
  }

  // ---------- runner events ----------
  private async relist(): Promise<void> {
    const list = await this.safe('listSessions', () => this.runner.listSessions());
    if (!list) return;
    this.mirror = new Map(list.map((s) => [s.key, s]));
    for (const id of Object.keys(this.store.state.threads)) this.syncStatus(id);
    this.publish();
  }

  private async streamLoop(): Promise<void> {
    let backoff = 1000;
    while (!this.stopped) {
      const ac = new AbortController();
      this.abort = ac;
      try {
        const since = this.store.state.lastSeq ?? undefined;
        await this.runner.events(
          since,
          (e) => this.onEvent(e),
          ac.signal,
          () => this.setRunnerUp(true),
        );
        backoff = 1000;
      } catch (e) {
        if (this.stopped) break;
        this.setRunnerUp(false);
        if (e instanceof RunnerError && e.status === 410) {
          this.setRunnerUp(true);
          this.inflight.clear();
          this.maxSeq = -1;
          this.store.state.lastSeq = null; // the replay buffer no longer reaches back: re-read the sessions, then follow live
          this.store.save();
          await this.relist();
          continue;
        }
        this.log.error('events stream', { detail: full(e) });
      }
      if (this.stopped) break;
      await this.sleep(backoff);
      backoff = Math.min(backoff * 2, 30_000);
    }
  }

  private setRunnerUp(up: boolean): void {
    if (this.runnerUp === up) return;
    this.healthEdge('runner', up);
    this.runnerUp = up;
    if (up) this.track(this.schedules.tick()); // items that waited for the runner
    this.publish();
  }

  // lastSeq only moves past events whose handler finished, so a crash replays the unfinished ones.
  private completeSeq(seq: number): void {
    if (!this.inflight.delete(seq)) return; // cleared by a stream reset: a late completion must not move the cursor
    const upTo = this.inflight.size ? Math.min(...this.inflight) - 1 : this.maxSeq;
    const st = this.store.state;
    if (st.lastSeq === null || upTo > st.lastSeq) {
      st.lastSeq = upTo;
      this.store.save();
    }
  }

  private persistFinals(): void {
    this.store.state.pendingFinals = Object.fromEntries(this.pendingFinals);
    this.store.save();
  }

  private onEvent(e: RunnerEvent): void {
    this.inflight.add(e.seq);
    this.maxSeq = Math.max(this.maxSeq, e.seq);
    let queued = false;
    try {
      if (e.type === 'session.updated') {
        this.mirror.set(e.key, e.session);
        this.syncStatus(e.key);
        this.publish();
        return;
      }
      const meta = this.live(e.key);
      if (!meta) return; // not a thread of this hub
      queued = true;
      this.enqueue(
        e.key,
        () => this.onThreadEvent(meta, e),
        () => this.completeSeq(e.seq),
      );
    } catch (x) {
      this.logOnce('event', full(x), e.type);
    } finally {
      if (!queued) this.completeSeq(e.seq);
    }
  }

  private enqueue(key: string, fn: () => Promise<void>, done?: () => void): void {
    const next = (this.chains.get(key) ?? Promise.resolve())
      .then(fn)
      .catch((e) => this.logOnce('event handler', full(e), key))
      .finally(done);
    this.chains.set(key, next);
    void next.then(() => {
      if (this.chains.get(key) === next) this.chains.delete(key);
    });
  }

  private async onThreadEvent(meta: ThreadMeta, e: RunnerEvent): Promise<void> {
    const id = meta.id;
    switch (e.type) {
      case 'assistant.text': {
        if (!e.final) {
          this.addChat({ threadId: id, role: 'assistant', text: e.text });
          return;
        }
        await this.postFinal(meta, e.text);
        return;
      }
      case 'assistant.file': {
        const l = this.turnFiles.get(id) ?? [];
        l.push(e.path);
        this.turnFiles.set(id, l);
        return;
      }
      case 'file.refused':
        await this.notify(id, `(file not sent: ${safeText(e.reason, 200)})`, false);
        return;
      case 'question.asked': {
        const s = this.mirror.get(id);
        if (s) this.mirror.set(id, { ...s, question: e.question });
        this.addChat({
          threadId: id,
          role: 'question',
          text: e.question.questions[0]?.question ?? 'Question',
          question: e.question,
        });
        this.syncStatus(id);
        this.publish();
        await this.safe('ask', () => this.chat.ask(id, e.question));
        return;
      }
      case 'question.cleared': {
        const s = this.mirror.get(id);
        if (s?.question?.requestId === e.requestId) this.mirror.set(id, { ...s, question: null });
        this.syncStatus(id);
        this.publish();
        await this.safe('cancelAsk', () => this.chat.cancelAsk(id));
        return;
      }
      case 'turn.finished':
        this.setTyping(id, false);
        this.turnFiles.delete(id);
        this.ackPending.delete(id);
        if (e.result === 'error')
          await this.notify(id, '⚠ The turn ended with an error. Send a message to try again.', true);
        return;
      case 'limit.reached': {
        this.setTyping(id, false);
        const at = e.resetsAt ? Date.parse(e.resetsAt) : NaN;
        await this.notify(id, `⚠ usage limit reached, resets ${Number.isNaN(at) ? 'unknown' : fmtDue(at)}`, true);
        return;
      }
      case 'session.error':
        this.setTyping(id, false);
        await this.notify(id, `⚠ session error: ${safeText(e.code, 40)} (log ${safeText(e.logRef, 40)})`, true);
        return;
      default:
        return;
    }
  }

  private async notify(threadId: string, t: string, mention: boolean): Promise<void> {
    this.addChat({ threadId, role: 'system', text: t });
    await this.safe('say', () => this.chat.say(threadId, { text: t, mention }));
  }

  private syncStatus(id: string): void {
    const m = this.live(id);
    if (!m) return;
    const s = this.mirror.get(id);
    const asking = s?.question != null;
    const scheduled = this.schedules.open(id).length > 0;
    const name = (m.paused ? '⏸ ' : '') + m.name;
    const k = `${asking}|${scheduled}|${name}`;
    if (this.shown.get(id) === k) return;
    this.track(
      this.safe('status', async () => {
        await this.chat.setThreadStatus(id, { name, asking, scheduled });
        this.shown.set(id, k); // only after success, so a failure retries on the next sync
      }),
    );
  }

  private setTyping(id: string, on: boolean): void {
    try {
      this.chat.typing(id, on);
    } catch (e) {
      this.logOnce('typing', full(e));
    }
    this.emit({ type: 'typing', threadId: id, on });
  }

  private denyList(): string[] {
    const s = this.settings;
    return denyList({
      stateDir: s.stateDir,
      tokenFile: s.runner.tokenFile,
      secretFile: s.drop?.secretFile,
      configDir: this.configDir,
    });
  }

  private fileOpts() {
    return {
      roots: this.settings.fileRoots,
      maxBytes: Number.MAX_SAFE_INTEGER,
      maxTotalBytes: Number.MAX_SAFE_INTEGER,
      deny: this.denyList(),
    };
  }

  // The final reply of a turn: recorded on the board, then posted once to the thread with a mention.
  private async postFinal(meta: ThreadMeta, raw: string): Promise<void> {
    const id = meta.id;
    const extra = this.turnFiles.get(id) ?? [];
    this.turnFiles.delete(id);
    if (/^\s*\[\[quiet\]\]\s*$/i.test(raw)) return; // the session has nothing for the user this turn
    const { text: body, requested } = extractFiles(raw);
    this.recordPrOrigin(meta, raw);
    const v = validate([...new Set([...requested, ...extra])], this.fileOpts());
    const attach: { path: string; name: string; size: number }[] = [];
    const chatFiles: NonNullable<ChatMessage['files']> = [];
    const lines = v.rejected.map((r) => `(not attached: ${path.basename(r.path)}: ${r.reason})`);
    const tmpDirs: string[] = [];
    let total = 0;
    for (const f of v.ok) {
      if (f.size <= DISCORD_FILE_LIMIT) {
        if (total + f.size > MAX_REQUEST_BYTES) {
          lines.push(`(not attached: ${f.name}: the message already holds 25 MiB of files)`); // not a big file: no drop, no gzip
          continue;
        }
        total += f.size;
        attach.push(f);
        chatFiles.push({ name: f.name, path: f.path, size: f.size });
        continue;
      }
      const b = await this.bigFile(meta, f, total, tmpDirs);
      lines.push(b.line);
      if (b.attach) {
        total += b.attach.size;
        attach.push(b.attach);
      }
      if (b.chat) chatFiles.push(b.chat);
    }
    const quiet = this.ackPending.has(id) && /^\s*Rules updated/i.test(body); // the one-line acknowledgement of a rules notice does not need a ping
    const out = [body, ...lines].filter(Boolean).join('\n') || (attach.length ? '📎' : '(empty reply)');
    this.addChat({ threadId: id, role: 'assistant', text: out, ...(chatFiles.length ? { files: chatFiles } : {}) });
    let sent = 0; // chunks already delivered: a retry resumes after them instead of repeating them
    let behind = false;
    try {
      // earlier finals of this thread are still queued: this one goes behind them, never ahead
      if (this.pendingFinals.get(id)?.length) {
        behind = true;
        throw new Error('earlier final replies are still queued');
      }
      const say = async (m: { text: string; files?: string[]; mention: boolean }): Promise<void> => {
        try {
          await this.chat.say(id, { ...m, ...(sent ? { skip: sent } : {}) });
        } catch (e) {
          sent = Math.max(sent, (e as { sent?: number }).sent ?? 0);
          throw e;
        }
      };
      const post = async (): Promise<void> => {
        try {
          await say({ text: out, files: attach.map((f) => f.path), mention: !quiet });
        } catch (e) {
          if (!attach.length) throw e;
          this.log.warn('attach failed', { detail: full(e) }); // Discord refused the upload: still deliver the text
          await say({
            text: `${out}
(files could not be uploaded)`,
            mention: !quiet,
          });
        }
      };
      for (let n = 1; ; n++) {
        try {
          await post();
          break;
        } catch (e) {
          if (n >= 3) throw e;
          this.log.error('say final retry', { id, detail: full(e) });
          await this.sleep((this.deps.sayRetryMs ?? 1000) * n);
          if (this.stopped) throw e;
        }
      }
    } catch (e) {
      if (!behind) this.log.error('say final', { id, detail: full(e) });
      // keep it for when Discord is back (setDiscordUp(true)); the files are not re-sent
      const q = this.pendingFinals.get(id) ?? [];
      q.push({
        text: attach.length
          ? `${out}
(files could not be uploaded)`
          : out,
        mention: !quiet,
        ...(sent ? { skip: sent } : {}),
      });
      this.pendingFinals.set(id, q);
      this.persistFinals();
    } finally {
      for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
    }
  }

  private async repostFinals(): Promise<void> {
    if (this.reposting || !this.pendingFinals.size) return; // drains never overlap
    this.reposting = true;
    try {
      await this.drainFinals();
    } finally {
      this.reposting = false;
    }
  }

  private async drainFinals(): Promise<void> {
    for (const [id, q] of [...this.pendingFinals]) {
      if (id !== 'main' && !this.live(id)) {
        this.pendingFinals.delete(id);
        this.persistFinals();
        continue;
      }
      try {
        while (q.length) {
          await this.chat.say(id, q[0]!);
          q.shift();
          this.persistFinals();
        }
        this.pendingFinals.delete(id);
        this.persistFinals();
      } catch (e) {
        const n = (e as { sent?: number }).sent;
        if (n && q[0]) q[0].skip = Math.max(q[0].skip ?? 0, n);
        if (goneError(e) || (e as { status?: unknown } | null)?.status === 410) {
          this.pendingFinals.delete(id); // the thread is gone: nothing to deliver to
          this.persistFinals();
          continue;
        }
        this.persistFinals();
        this.logOnce('say final', full(e), id); // still down: stays pending for the next setDiscordUp(true)
      }
    }
  }

  // A file above Discord's limit: the drop first, then a gzip copy that fits, else a note.
  private async bigFile(
    meta: ThreadMeta,
    f: { path: string; name: string; size: number },
    total: number,
    tmpDirs: string[],
  ): Promise<{
    line: string;
    attach?: { path: string; name: string; size: number };
    chat?: NonNullable<ChatMessage['files']>[number];
  }> {
    // Earlier awaits (other uploads) separate this from postFinal's check: check again and copy the bytes in the same
    // synchronous step, then read only the hub-owned copy (no check/use race, as in the Discord adapter).
    let snap: string;
    let dir: string;
    try {
      const again = validate([f.path], this.fileOpts()).ok[0];
      if (!again) return { line: `(not attached: ${f.name}: it changed after the check)` };
      const base = hubGzDir(this.settings.stateDir); // an allowed file root, so the adapter can attach the copy
      ensureOwnerOnlyDir(base);
      dir = fs.mkdtempSync(path.join(base, 'g-'));
      tmpDirs.push(dir);
      snap = path.join(dir, f.name);
      fs.copyFileSync(again.path, snap);
    } catch (e) {
      this.log.error('big file copy failed', { detail: full(e) });
      return { line: `(not attached: ${f.name}: could not be read)` };
    }
    const drop = this.settings.drop;
    if (drop && this.dropSecret) {
      try {
        const r = await (this.deps.putToDrop ?? putToDrop)({
          url: drop.url,
          secret: this.dropSecret,
          thread: meta.id,
          folder: this.folders.get(meta.id) ?? meta.folder,
          file: { name: f.name, path: snap },
          now: this.clock.now(),
        });
        return {
          line: `file in drop: ${r.path} (${r.size} bytes, sha256 ${r.sha256})`,
          chat: { name: f.name, path: r.path, size: r.size, sha256: r.sha256 },
        };
      } catch (e) {
        this.log.error('drop put failed', { detail: full(e) });
      }
    }
    try {
      const dest = path.join(dir, `${f.name}.gz`);
      await gzipFile(snap, dest);
      const size = fs.statSync(dest).size;
      if (size <= DISCORD_FILE_LIMIT && total + size <= MAX_REQUEST_BYTES)
        return {
          line: `(${f.name} is over 20 MiB: attached compressed)`,
          attach: { path: dest, name: `${f.name}.gz`, size },
          chat: { name: `${f.name}.gz`, path: dest, size },
        };
    } catch (e) {
      this.log.error('gzip failed', { detail: full(e) });
    }
    return { line: `(not attached: ${f.name}: file too large and no drop reachable)` };
  }

  private recordPrOrigin(meta: ThreadMeta, t: string): void {
    if (meta.review) return; // a review thread talks about other people's PRs
    const o = this.store.state.prOrigin;
    // shortcut: the first thread to mention a URL keeps it (never overwritten); approvedGreen also requires the agent as author
    for (const m of t.matchAll(PR_URL)) {
      const key = `${m[1]}#${m[2]}`;
      if (!o[key]) {
        o[key] = meta.id;
        this.store.save();
      }
    }
  }

  // ---------- board model ----------
  private live(id: string): ThreadMeta | null {
    const m = this.store.state.threads[id];
    return m && !m.closed ? m : null;
  }

  snapshot(): BoardState {
    const sessions: BoardSession[] = [];
    for (const m of Object.values(this.store.state.threads)) {
      if (m.closed) continue;
      const s = this.mirror.get(m.id);
      sessions.push({
        id: m.id,
        name: m.name,
        state: threadState(s),
        asking: s?.question != null,
        model: m.model,
        lastUserMessageAt: m.lastUserMessageAt,
        scheduleCount: this.schedules.open(m.id).length,
        todoCount: this.todos.list(m.id).length,
        background: s?.background ?? 0,
        contextPercent: s?.contextPercent ?? null,
        ...(m.review ? { review: m.review } : {}),
        folder: this.folders.get(m.id) ?? m.folder,
      });
    }
    let quota: Quota | null = null;
    try {
      quota = this.quotaFn();
    } catch (e) {
      this.logOnce('quota', full(e));
    }
    return {
      now: this.clock.now(),
      main: { name: 'Main' },
      sessions,
      schedules: this.schedules.all(),
      todos: this.todos.recent(),
      prs: this.prFeed?.cards() ?? [],
      quota,
      health: { runner: this.runnerUp, discord: this.discordUp, drop: this.settings.drop ? !!this.dropUp : null },
    };
  }

  /** Publishes the board state to subscribers once per tick, however many changes happened. */
  publish(): void {
    if (this.publishQueued) return;
    this.publishQueued = true;
    queueMicrotask(() => {
      this.publishQueued = false;
      if (this.subs.size) this.emit({ type: 'state', state: this.snapshot() });
    });
  }

  private emit(e: HubEvent): void {
    for (const fn of [...this.subs]) {
      try {
        fn(e);
      } catch (x) {
        this.logOnce('subscriber', full(x));
      }
    }
  }

  subscribe(fn: (e: HubEvent) => void): () => void {
    this.subs.add(fn);
    return () => void this.subs.delete(fn);
  }

  history(threadId: string): ChatMessage[] {
    return [...this.store.chat(threadId)];
  }

  hasThread(threadId: string): boolean {
    return threadId === 'main' || this.live(threadId) !== null;
  }

  private addChat(m: Omit<ChatMessage, 'id' | 't'>): ChatMessage {
    const msg: ChatMessage = {
      ...m,
      id: `${this.clock.now().toString(36)}-${(++this.msgN).toString(36)}`,
      t: this.clock.now(),
    };
    if (m.threadId !== 'main' && !this.store.state.threads[m.threadId]) return msg; // unregistered thread: nothing is recorded or shown
    this.store.addChat(msg);
    this.emit({ type: 'chat', message: { ...msg } });
    return msg;
  }

  private updateChat(threadId: string, id: string, patch: Partial<ChatMessage>): void {
    const m = this.store.updateChat(threadId, id, patch);
    if (m) this.emit({ type: 'chat', message: { ...m } });
  }

  // ---------- incoming text and commands ----------
  incoming(i: Incoming): Promise<CommandResult> {
    return this.handle(i, true);
  }

  private async handle(i: Incoming, record: boolean): Promise<CommandResult> {
    const r = await this.handleInner(i, record);
    if (r.kind === 'text') this.addChat({ threadId: i.threadId, role: 'system', text: r.text }); // every text result, once
    return r;
  }

  private async handleInner(i: Incoming, record: boolean): Promise<CommandResult> {
    const handles = i.origin === 'web' ? (i.attachments ?? []) : [];
    try {
      if (i.origin === 'web' && i.attachments?.length) {
        // the board sends upload handles, never paths
        const paths = i.attachments.map((h) => this.uploads.get(h));
        if (!paths.every((p): p is string => p !== undefined))
          return failed('Unknown attachment: upload the file again.');
        i = { ...i, attachments: paths };
      }
      const tid = i.threadId;
      const t = String(i.text ?? '');
      let meta: ThreadMeta | null = null;
      if (tid !== 'main') {
        const known = this.store.state.threads[tid];
        if (known?.closed) return failed('This thread is closed.');
        meta = known ?? (i.threadName ? this.register(tid, i.threadName) : null); // never a placeholder name: it would be pushed to Discord
        if (!meta) return failed('Unknown thread.');
      }
      const parsed = t.trimStart().startsWith('!') ? parse(t) : null;
      if (record) this.addChat({ threadId: tid, role: 'user', text: t, origin: i.origin });
      let r: CommandResult;
      if (parsed) {
        r =
          i.origin === 'web' && !WEB_COMMANDS.has(parsed.name)
            ? text(`!${parsed.name} cannot be sent from the board: send it from Discord.`)
            : tid === 'main' && parsed.name !== 'error' && !MAIN_COMMANDS.has(parsed.name)
              ? text(`!${parsed.name} works in a thread. ${MAIN_HINT}`)
              : await this.command(tid, meta, parsed);
      } else if (meta) r = await this.userText(meta, i);
      else r = text(MAIN_HINT);
      // single-use, consumed only once the send went through (a failed send leaves the handle usable); the file stays
      if (r.kind === 'none') for (const h of handles) this.uploads.delete(h);
      return r;
    } catch (e) {
      this.log.error('incoming', { id: i.threadId, detail: full(e) });
      return failed(
        e instanceof RunnerError ? `⚠ the session service answered ${e.status}` : '⚠ internal error, see the hub log',
      );
    }
  }

  // A thread the hub did not create (made by hand in Discord): the first message registers it.
  private register(id: string, name: string, o: { cwd?: string; review?: string } = {}): ThreadMeta | null {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return null;
    const now = this.clock.now();
    const m: ThreadMeta = {
      id,
      name: stripIcons(name) || name,
      folder: '',
      cwd: o.cwd ?? this.settings.sourceRoot,
      model: DEFAULT_MODEL,
      created: now,
      lastUserMessageAt: now,
      rulesHash: this.curRules().hash, // a new session starts with today's rules in its system prompt
      ...(o.review ? { review: o.review } : {}),
    };
    m.folder = this.folders.assign(id, m.name);
    this.store.state.threads[id] = m;
    this.store.state.folders = this.folders.toJSON();
    this.store.save();
    this.publish();
    return m;
  }

  private touchUser(meta: ThreadMeta): void {
    meta.lastUserMessageAt = this.clock.now(); // the board's sort key: only text the user submitted moves it
    this.store.save();
    this.publish();
  }

  private async userText(meta: ThreadMeta, i: Incoming): Promise<CommandResult> {
    this.touchUser(meta);
    if (i.origin === 'web') await this.safe('mirror', () => this.chat.say(meta.id, { text: `🌐 ${i.text}` })); // Discord stays a complete record
    if (meta.paused) {
      const extra = (i.attachments ?? []).map((p) => `\n[attachment: ${p}]`).join('');
      (meta.held ??= []).push({ t: this.clock.now(), text: i.text + extra });
      this.store.save();
      return NONE;
    }
    try {
      await this.toSession(meta, i.text, { attachments: i.attachments, typing: true });
    } catch (e) {
      this.setTyping(meta.id, false);
      this.log.error('send', { id: meta.id, detail: full(e) });
      return failed(`⚠ could not reach the session${e instanceof RunnerError ? ` (${e.status})` : ''}. Try again.`);
    }
    return NONE;
  }

  // ---------- sending to the runner ----------
  private curRules(): rules.RulesSnapshot {
    const snap = rules.snapshot(this.rulesCfg.files, this.lastRules?.map, (f, code) =>
      this.logOnce('rules file unreadable', code, f),
    );
    this.lastRules = snap;
    try {
      rules.store(this.settings.stateDir, snap);
    } catch (e) {
      this.logOnce('rules store', full(e));
    }
    return snap;
  }

  private systemPrompt(meta: ThreadMeta): string {
    const snap = this.curRules();
    const ruleText = Object.entries(snap.map)
      .filter(([f, t]) => t && !/CLAUDE\.md$/i.test(f))
      .map(([f, t]) => `## Rules from ${f}\n${t}`)
      .join('\n\n');
    const folder = this.folders.get(meta.id) ?? meta.folder;
    return [
      `You are a Claude Code session running in a Discord thread named "${meta.name}" (thread id ${meta.id}). You are managed from Discord and a browser board: the user is not at a terminal. One thread is one session; the user reads only your final reply of each turn.`,
      `The thread name is the user's own title for this work: treat it as the topic. Your working folder is ${meta.cwd}.`,
      'If you do not know what the user wants, ask with the AskUserQuestion tool and wait. Be quiet: no mid-turn status. When you have nothing for the user, end the turn with exactly `[[quiet]]` as your whole reply.',
      ruleText
        ? `The following rules are part of your instructions; you already have them, do not go looking for them in files:\n${ruleText}`
        : '',
      fileHint(this.settings.fileRoots),
      `Your thread folder: in\\${folder}, out\\${folder}`,
      `Thread title: ${meta.name}`,
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  private async ensureSession(meta: ThreadMeta): Promise<void> {
    if (this.mirror.has(meta.id) && !this.needPut.has(meta.id)) return;
    const s = await this.runner.putSession(meta.id, {
      model: meta.model || DEFAULT_MODEL,
      cwd: meta.cwd || this.settings.sourceRoot,
      appendSystemPrompt: this.systemPrompt(meta),
    });
    const had = this.mirror.has(meta.id);
    this.mirror.set(meta.id, s);
    this.needPut.delete(meta.id);
    if (!had) meta.rulesHash = this.curRules().hash; // the fresh system prompt carries today's rules
    this.syncStatus(meta.id);
    this.publish();
  }

  // raw: no rules prefix (slash commands must stay first; internal notices). Never changes lastUserMessageAt.
  private async toSession(
    meta: ThreadMeta,
    t: string,
    o: { attachments?: string[] | undefined; typing?: boolean; raw?: boolean } = {},
  ): Promise<void> {
    await this.ensureSession(meta);
    let out = t;
    let newHash: string | undefined; // stored only after the runner accepted the send
    let afterSend: (() => Promise<void>) | undefined;
    if (!o.raw) {
      const snap = this.curRules();
      if (meta.rulesHash !== snap.hash) {
        const ch = this.rulesChange(meta, snap);
        newHash = snap.hash;
        if (ch) {
          out = rules.bundle(ch, { ack: false }) + t;
          const note = '📜 Global rules changed while this session was stopped (sent with your message).';
          afterSend = async () => {
            this.addChat({
              threadId: meta.id,
              role: 'inject',
              text: `Rules updated: ${ch.length > 300 ? ch.slice(0, 300) + '…' : ch}`,
            });
            await this.safe('rules note', () => this.chat.say(meta.id, { text: note }));
          };
        }
      }
    }
    if (o.typing) this.setTyping(meta.id, true);
    try {
      await this.runner.send(meta.id, out, o.attachments?.length ? o.attachments : undefined);
      if (newHash) {
        meta.rulesHash = newHash;
        this.store.save();
      }
      await afterSend?.();
    } catch (e) {
      if (o.typing) this.setTyping(meta.id, false);
      throw e;
    }
  }

  private rulesChange(meta: ThreadMeta, snap: rules.RulesSnapshot): string {
    const old = meta.rulesHash ? rules.load(this.settings.stateDir, meta.rulesHash) : null;
    return old ? rules.diff(old, snap.map) : rules.full(snap.map);
  }

  /** Rules delivery (port of the router's checkRules). now=false: a changed fingerprint must be seen twice, so a file being edited does not broadcast every save. */
  async checkRules(now = false): Promise<number> {
    const snap = this.curRules();
    if (!now && snap.hash !== this.rulesSeen) {
      this.rulesSeen = snap.hash;
      return 0;
    }
    this.rulesSeen = snap.hash;
    let n = 0;
    for (const meta of Object.values(this.store.state.threads)) {
      if (meta.closed || meta.rulesHash === snap.hash || !this.mirror.get(meta.id)?.live) continue; // stopped ones get it with their next message
      try {
        const ch = this.rulesChange(meta, snap);
        n++;
        if (!ch) {
          meta.rulesHash = snap.hash;
          continue;
        }
        this.ackPending.add(meta.id); // before the send: the session's acknowledgement may arrive at once
        try {
          await this.runner.send(meta.id, rules.bundle(ch, { ack: true }));
        } catch (e) {
          this.ackPending.delete(meta.id);
          throw e; // nothing is posted until delivery succeeds, so a failing send does not repeat the notice every tick
        }
        meta.rulesHash = snap.hash;
        this.addChat({
          threadId: meta.id,
          role: 'inject',
          text: `Rules updated: ${ch.length > 300 ? ch.slice(0, 300) + '…' : ch}`,
        });
        await this.safe('rules note', () =>
          this.chat.say(meta.id, { text: '📜 Global rules changed (sent to the session).' }),
        );
      } catch (e) {
        this.logOnce('rules delivery', full(e), meta.id);
      }
    }
    this.store.save();
    return n;
  }

  // ---------- commands ----------
  private async command(tid: string, meta: ThreadMeta | null, p: Parsed): Promise<CommandResult> {
    switch (p.name) {
      case 'error':
        return text(p.message);
      case 'help':
        return text(HELP);
      case 'new':
        return text(await this.newThread(p.text));
      case 'rule':
        return text(
          (
            await this.newThread(
              `rule: ${p.text.replace(/\s+/g, ' ')}`,
              rules.curatorPrompt(p.text, this.rulesCfg),
              false,
            )
          ).replace(
            / Your first message there starts the session\./,
            ' The rules curator is working on it there and will ask you if anything is unclear.',
          ),
        );
      case 'review':
        return text(await this.reviewCmd(p.text));
      case 'sessions':
        return text(this.sessionsReport());
      case 'prs':
        return text(this.prsReport());
      case 'todo':
        return this.todoCmd(tid, p.text, p.done);
      case 'in':
      case 'at':
      case 'remind':
      case 'schedules':
      case 'cancel':
        return this.scheduleCmd(tid, p.name, 'text' in p ? p.text : '');
      case 'signin':
        if (!this.auth) return text('Board sign-in is not configured.');
        this.auth.ownerRecover();
        return text('Board sign-in is open again: the lockout and the hourly counters are cleared.');
      case 'signout-all': {
        if (!this.auth) return text('Board sign-in is not configured.');
        const n = this.auth.signOutAll();
        return text(`Signed out ${plural(n, 'board session')}.`);
      }
    }
    if (!meta) return text(`!${p.name} works in a thread. ${MAIN_HINT}`);
    switch (p.name) {
      case 'stop': {
        this.setTyping(meta.id, false);
        try {
          await this.runner.interrupt(meta.id);
          return text('Stopped.');
        } catch (e) {
          if (e instanceof RunnerError && (e.status === 409 || e.status === 404)) return text('Nothing running.');
          throw e;
        }
      }
      case 'model': {
        meta.model = p.model;
        this.store.save();
        if (this.mirror.get(meta.id)?.state === 'running')
          this.needPut.add(meta.id); // a running turn is not restarted: the change lands before the next message
        else {
          this.needPut.add(meta.id);
          await this.ensureSession(meta);
        }
        this.publish();
        return text(`Model set to ${p.model}; it applies from the next message.`);
      }
      case 'close':
        return this.close(meta);
      case 'dump':
        for (const [what, key] of [
          ['memory script', 'memoryScript'],
          ['registry script', 'registryScript'],
        ] as const) {
          const p = this.settings[key];
          if (p && !fs.existsSync(p))
            return text(`!dump failed: ${what} not found at ${p}, set ${key} in config.json.`);
        }
        await this.toSession(meta, dumpPrompt(this.settings), { typing: true });
        return NONE;
      case 'pause':
      case 'resume':
      case 'peek':
      case 'discard':
        return text(
          await this.pauseCmd(
            meta,
            p.name as 'pause' | 'resume' | 'peek' | 'discard',
            'text' in p ? p.text : undefined,
          ),
        );
    }
    return NONE;
  }

  private async newThread(arg: string, startText?: string, parseFolder = true): Promise<string> {
    let title = arg;
    let cwd: string | undefined;
    let note = '';
    const at = parseFolder ? arg.lastIndexOf(' in ') : -1; // !rule text is prose: ' in x' is never a folder
    if (at > 0) {
      // only a folder that exists under the source root counts; otherwise ' in ...' stays in the title
      let root = path.resolve(this.settings.sourceRoot);
      let dir = path.resolve(root, arg.slice(at + 4).trim());
      try {
        // resolve links first: a junction/symlink inside the root must not lead outside it
        root = fs.realpathSync(root);
        dir = fs.realpathSync(dir);
      } catch {
        dir = '';
      }
      const rel = dir && path.relative(root, dir);
      if (
        rel &&
        !rel.startsWith('..') &&
        !path.isAbsolute(rel) &&
        fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()
      ) {
        title = arg.slice(0, at).trim();
        cwd = dir;
      } else
        note = ` ("${safeText(arg.slice(at + 4).trim(), 60)}" is not a folder under ${this.settings.sourceRoot}, so it stays in the title and the session works in the source root)`;
    }
    // eslint-disable-next-line no-control-regex
    title =
      title
        .split(/\r?\n/)[0]!
        .replace(/[\x00-\x1f]/g, '')
        .slice(0, 100)
        .trim() || 'new session';
    let id: string;
    try {
      id = await this.chat.createThread(title);
    } catch (e) {
      this.log.error('new thread', { detail: full(e) });
      return `!new failed: the thread could not be created (${short(e).slice(0, 100)}).`;
    }
    const m = this.register(id, title, cwd ? { cwd } : {});
    if (!m) return '!new failed: the chat service returned an unusable thread id.';
    if (startText) {
      try {
        await this.toSession(m, startText, { typing: true });
      } catch (e) {
        this.log.error('rule start', { detail: full(e) });
        return `<#${id}> was created, but the session could not be started (${short(e).slice(0, 100)}). Type in the thread to retry.`;
      }
    }
    return `<#${id}> is ready${cwd ? ` (working folder ${cwd})` : ''}. Your first message there starts the session.${note}`;
  }

  private posterPath(): string {
    try {
      const home = this.deps.homeDir ?? os.homedir();
      const file = this.settings.claudePluginsFile ?? path.join(home, '.claude', 'plugins', 'installed_plugins.json');
      const j = JSON.parse(fs.readFileSync(file, 'utf8')) as {
        plugins?: Record<string, unknown>;
      };
      for (const [k, v] of Object.entries(j.plugins ?? j))
        if (k.startsWith('jewzaam-reviews@'))
          for (const e of ([] as { installPath?: string }[]).concat(v as never)) {
            const p = path.join(e?.installPath ?? '', POSTER_REL);
            if (e?.installPath && fs.existsSync(p)) return p.replace(/\\/g, '/');
          }
    } catch {
      /* no plugin list: use the clone */
    }
    return `${this.settings.sourceRoot.replace(/\\/g, '/')}/jewzaam-reviews/${POSTER_REL}`;
  }

  private reviewScriptsDir(): string {
    return this.deps.reviewScriptsDir ?? this.settings.reviewScriptsDir ?? defaultReviewScriptsDir;
  }

  private async startRun(
    meta: ThreadMeta,
    r: review.ReviewTarget,
    co: { path: string; sha: string; base: string },
  ): Promise<void> {
    const scriptsDir = this.reviewScriptsDir().replace(/\\/g, '/');
    // raw: the skill invocation must be the first characters of the message
    await this.toSession(meta, review.startMessage(r, co.base), { raw: true, typing: true });
    await this.toSession(
      meta,
      review.postMessage(r, {
        scriptsDir,
        poster: this.posterPath(),
        sha: co.sha,
        onBehalfOf: this.settings.githubUser,
      }),
      {
        raw: true,
      },
    );
  }

  private async reviewCmd(arg: string): Promise<string> {
    const r = review.parseReviewArg(arg);
    if (!r)
      return '!review needs a GitHub pull request or repository URL: !review https://github.com/<owner>/<repo>[/pull/<n>] [text]';
    const pack = path.join(this.reviewScriptsDir(), 'pack-findings.ps1');
    if (!fs.existsSync(pack))
      return `!review failed: pack-findings.ps1 not found at ${pack}, set reviewScriptsDir in config.json.`;
    const key = review.reviewKey(r);
    const checkout = this.deps.checkout ?? review.checkout;
    const old = Object.values(this.store.state.threads).find((t) => t.review === key && !t.closed);
    if (old) {
      let gone = false;
      try {
        await this.chat.say(old.id, { text: `🔁 New review run for ${key}.` });
      } catch (e) {
        if (!goneError(e)) {
          this.log.error('review say', { id: old.id, detail: full(e) });
          return `!review failed: ${short(e)}`;
        }
        gone = true;
      }
      if (!gone) {
        const co = await checkout(r.url, { quarantineRoot: this.settings.quarantineRoot });
        if (!co.ok) {
          this.log.warn('review checkout', { id: r.url, detail: co.error });
          return `<#${old.id}> exists, but the checkout failed: ${co.error}`;
        }
        const prev = old.cwd;
        const hadPut = this.needPut.has(old.id);
        old.cwd = co.path;
        this.needPut.add(old.id);
        this.store.save();
        try {
          await this.startRun(old, r, co);
        } catch (e) {
          this.log.error('review rerun', { detail: full(e) });
          old.cwd = prev; // the new run never started: the thread keeps its previous checkout
          // a put may have landed on the new cwd: when the cwd changed, the runner must be re-pointed at prev
          if (prev !== co.path) this.needPut.add(old.id);
          else if (!hadPut) this.needPut.delete(old.id);
          this.store.save();
          if (prev !== co.path) this.rmReviewCheckout(co.path);
          return `<#${old.id}> exists, but the new review run could not be started (${short(e).slice(0, 100)}). The earlier checkout is kept; try !review again.`;
        }
        if (prev !== co.path) this.rmReviewCheckout(prev);
        return `<#${old.id}> is the review thread for ${key}; a new review run started there (head ${co.sha.slice(0, 7)}). Earlier findings zips stay in the thread. To verify fixes or ask questions, type in the thread.`;
      }
      this.forget(old);
    }
    const co = await checkout(r.url, { quarantineRoot: this.settings.quarantineRoot });
    if (!co.ok) {
      this.log.warn('review checkout', { id: r.url, detail: co.error });
      return `!review failed: ${co.error}`;
    }
    let id: string;
    try {
      id = await this.chat.createThread(review.threadTitle(r));
    } catch (e) {
      this.log.error('review thread', { detail: full(e) });
      return `!review failed: the thread could not be created (${short(e).slice(0, 100)}).`;
    }
    const m = this.register(id, review.threadTitle(r), { cwd: co.path, review: key });
    if (!m) return '!review failed: the chat service returned an unusable thread id.';
    try {
      await this.startRun(m, r, co);
    } catch (e) {
      this.log.error('review start', { detail: full(e) });
      return `<#${id}> was created, but the session could not be started (${short(e).slice(0, 100)}). Type in the thread to retry.`;
    }
    return `<#${id}> started (checkout ${co.path}, head ${co.sha.slice(0, 7)}). ${r.n ? 'Findings are posted to the PR when the review ends.' : 'Findings are reported in the thread when the review ends.'} Ask in the thread to verify fixes later.`;
  }

  // Ends a thread's bookkeeping (not the chat thread): used by !close and when a thread turns out to be deleted.
  private forget(meta: ThreadMeta): void {
    meta.closed = true;
    meta.closedAt = this.clock.now();
    this.rmReviewCheckout(meta.cwd);
    this.schedules.dropThread(meta.id);
    this.todos.dropThread(meta.id);
    this.folders.release(meta.id);
    this.store.state.folders = this.folders.toJSON();
    this.mirror.delete(meta.id);
    this.shown.delete(meta.id);
    if (this.pendingFinals.delete(meta.id)) this.persistFinals();
    this.turnFiles.delete(meta.id);
    this.ackPending.delete(meta.id);
    this.needPut.delete(meta.id);
    for (const [pr, tid] of Object.entries(this.store.state.prOrigin))
      if (tid === meta.id)
        for (const k of [...this.mergeFails.keys()]) if (k.startsWith(`${pr}@`)) this.mergeFails.delete(k);
    this.store.dropChat(meta.id);
    this.store.save();
    this.publish();
  }

  private async close(meta: ThreadMeta): Promise<CommandResult> {
    const id = meta.id;
    try {
      await this.runner.remove(id);
    } catch (e) {
      const st = (e as { status?: number } | null)?.status;
      if (st !== 404 && st !== 410) {
        this.log.error('remove', { detail: full(e) });
        return text(
          `Close failed: the runner did not remove the session (${short(e)}). The thread is kept; try !close again.`,
        );
      }
    }
    this.forget(meta);
    const t = 'Session ended; archiving this thread.';
    await this.safe('say', () => this.chat.say(id, { text: t })); // reply first: an archived thread takes no bot message
    await this.safe('archive', () => this.chat.archiveThread(id));
    return NONE;
  }

  private async pauseCmd(
    meta: ThreadMeta,
    name: 'pause' | 'resume' | 'peek' | 'discard',
    arg: string | undefined,
  ): Promise<string> {
    const held = meta.held ?? [];
    const n = held.length;
    switch (name) {
      case 'pause':
        if (meta.paused) return `⏸ Already paused (${n} held).`;
        meta.paused = true;
        meta.held = [];
        this.store.save();
        this.syncStatus(meta.id);
        return `⏸ Paused. Messages are held until !resume.${this.mirror.get(meta.id)?.state === 'running' ? ' The current turn will finish.' : ''}`;
      case 'resume': {
        if (!meta.paused) return 'Not paused.';
        if (n) {
          // Take the batch before the await: a second !resume (Discord and board at once) then finds nothing to send twice.
          meta.held = [];
          try {
            await this.toSession(meta, held.map((h) => `[${hm(h.t)}] ${h.text}`).join('\n\n---\n\n'), { typing: true });
          } catch (e) {
            meta.held = [...held, ...(meta.held ?? [])]; // back in front of anything that arrived meanwhile
            return `Resume failed, still paused with ${plural(n, 'held message')}: ${short(e)}`; // state kept
          }
        }
        // Messages that arrived during the await stay held and the thread stays paused (nothing is lost,
        // nothing is sent out of the user's sight); the next !resume sends them.
        const left = (meta.held ?? []).length;
        if (!left) meta.paused = false;
        this.store.save();
        this.syncStatus(meta.id);
        if (left)
          return `▶ Sent ${plural(n, 'message')}; ${plural(left, 'message')} arrived meanwhile, still paused (!resume again).`;
        if (!n) return '▶ Resumed (nothing held).';
        return `▶ Resumed, sent ${plural(n, 'message')} as one prompt.`;
      }
      case 'peek': {
        if (!n) return meta.paused ? '📥 Nothing held yet.' : 'Not paused, nothing held.';
        if (arg) {
          const h = held[+arg - 1];
          return h ? `#${arg} [${hm(h.t)}] ${h.text}` : `No held message #${arg} (there are ${n}).`;
        }
        return held
          .map((h, k) => {
            const t = h.text.replace(/\s+/g, ' ');
            return `${k + 1}. [${hm(h.t)}] ${t.length > 100 ? t.slice(0, 100) + '…' : t}`;
          })
          .join('\n');
      }
      case 'discard':
        if (!n) return 'Nothing held.';
        if (arg) {
          if (!held[+arg - 1]) return `No held message #${arg} (there are ${n}).`;
          held.splice(+arg - 1, 1);
          this.store.save();
          return `🗑 Dropped #${arg}. ${plural(held.length, 'message')} left.`;
        }
        meta.held = [];
        this.store.save();
        return `🗑 Dropped ${plural(n, 'message')}.${meta.paused ? ' Still paused.' : ''}`;
    }
  }

  private scheduleCmd(tid: string, name: 'in' | 'at' | 'remind' | 'schedules' | 'cancel', arg: string): CommandResult {
    const main = tid === 'main';
    if (name === 'schedules') {
      const items = [...this.schedules.open(main ? undefined : tid), ...this.schedules.failed(main ? undefined : tid)];
      if (!items.length) return text(main ? 'Nothing scheduled.' : 'Nothing scheduled here.');
      return { kind: 'schedules', scope: tid, items, byThread: main };
    }
    if (name === 'cancel') {
      const id = +arg.replace('#', '');
      return text(
        this.schedules.cancel(id, main ? undefined : tid) ? `Cancelled #${id}.` : `No scheduled item #${id} here.`,
      );
    }
    const w = parseWhen(name, arg, this.clock.now());
    if ('error' in w) return text(w.error);
    const remind = name === 'remind';
    const when = fmtDue(w.due); // format first: a failure here must not leave an item the user was never told about
    const id = this.schedules.add({ kind: remind ? 'remind' : 'session', threadId: tid, due: w.due, text: w.text });
    return text(`${remind ? 'Reminder' : 'Scheduled'} #${id} for ${when}.`);
  }

  private todoCmd(tid: string, add: string | undefined, doneList: boolean | undefined): CommandResult {
    if (add) return text(`To-do #${this.todos.add(tid, add)} added.`);
    const main = tid === 'main';
    const done = !!doneList;
    const items = this.todos.list(main ? undefined : tid, done);
    if (!items.length) return text(`No ${done ? 'completed ' : ''}to-dos${main ? '' : ' here'}.`);
    return { kind: 'todos', scope: tid, items, byThread: main, done };
  }

  private sessionsReport(): string {
    const now = this.clock.now();
    const groups: Record<string, { line: string; t: number }[]> = {
      waiting: [],
      running: [],
      pending: [],
      idle: [],
      stopped: [],
    };
    for (const m of Object.values(this.store.state.threads)) {
      if (m.closed) continue;
      const s = this.mirror.get(m.id);
      const g = s?.question ? 'waiting' : threadState(s);
      const t = m.lastUserMessageAt ?? 0;
      groups[g]!.push({
        t,
        line: `\`${(m.model || '?').padEnd(6)} ${(t ? fmtAgo(now - t) : 'never').padStart(3)}\` <#${m.id}>${s?.background ? ` (+${s.background} bg)` : ''}`,
      });
    }
    const out: string[] = [];
    for (const [g, rows] of Object.entries(groups)) {
      if (!rows.length) continue;
      rows.sort((a, b) => b.t - a.t);
      out.push(...(out.length ? [''] : []), `**${g}** (${rows.length})`, ...rows.map((r) => r.line));
    }
    return out.length ? out.join('\n') : `No sessions. ${MAIN_HINT}`;
  }

  private prsReport(): string {
    if (!this.prFeed) return 'The PR feed is not configured.';
    const cards = this.prFeed.cards();
    const titles: Record<PrCard['state'], string> = {
      ready: 'Ready for your review',
      pending: 'Pending automated review',
      reviewing: 'Reviewing',
      editing: 'Editing (sent back)',
      approved: 'Approved',
    };
    const out: string[] = [];
    for (const st of Object.keys(titles) as PrCard['state'][]) {
      const g = cards.filter((c) => c.state === st);
      if (!g.length) continue;
      out.push(
        ...(out.length ? [''] : []),
        `**${titles[st]}** (${g.length})`,
        ...g.map((c) => `- [${c.repo}#${c.number}](<${c.url}>) ${safeText(c.title, 100)} (${c.tag})`),
      );
    }
    if (!out.length) out.push('No pull requests need attention.');
    if (this.prFeed.lastError) out.push('', `(PR data may be stale: ${safeText(this.prFeed.lastError, 120)})`);
    return out.join('\n');
  }

  // ---------- schedules ----------
  private async fireScheduled(it: ScheduleItem, late: boolean): Promise<void | 'drop'> {
    const tid = it.threadId;
    const meta = tid === 'main' ? null : this.live(tid);
    if (tid !== 'main' && !meta) return 'drop';
    const tag = late ? ' (late)' : '';
    try {
      if (it.kind === 'remind') {
        await this.chat.say(tid, { text: `⏰${tag} ${it.text}`, mention: true });
        this.addChat({ threadId: tid, role: 'system', text: `⏰${tag} ${it.text}` });
        return;
      }
      await this.toSession(meta!, it.text, { typing: true }); // a failure retries with nothing posted yet
      const note = `⏰ #${it.id}${tag}: ${it.text}`;
      this.addChat({ threadId: tid, role: 'inject', text: note });
      await this.safe('schedule note', () => this.chat.say(tid, { text: note })); // context for the user; the session got the bare text
    } catch (e) {
      if (!(e instanceof RunnerError) && goneError(e)) return 'drop'; // a runner 404 is not a deleted thread: retry
      this.log.error('scheduled delivery failed', { id: it.id, detail: full(e) });
      throw e;
    }
  }

  private async scheduleFailed(it: ScheduleItem): Promise<void> {
    await this.safe('schedule notice', () =>
      this.chat.say(it.threadId, {
        text: `⚠ could not deliver scheduled #${it.id} (${safeText(it.text, 100)})`,
        mention: true,
      }),
    );
  }

  // ---------- PR feed ----------
  private async pollPrs(): Promise<void> {
    if (!this.prFeed) return;
    await this.safe('pr poll', () => this.prFeed!.poll());
    this.store.state.announcedPrs = this.prFeed.announced();
    this.store.save();
    this.publish();
  }

  /** PrFeed `onApprovedGreen` callback (main wires it): once per head commit, tells the authoring session to merge. */
  onApprovedGreen(p: RawPr): void {
    this.track(this.approvedGreen(p));
    this.store.state.announcedPrs = this.prFeed?.announced() ?? this.store.state.announcedPrs;
    this.store.save();
  }

  private async approvedGreen(p: RawPr): Promise<void> {
    // Only the agent account's PRs are merged by a session; anyone else's PR is the user's call.
    const agent = this.settings.agentUser ?? ''; // the feed only runs when it is set
    if (!agent || String(p.author ?? '').toLowerCase() !== agent.toLowerCase()) {
      await this.notify(
        'main',
        `PR ${p.url} is approved and all required checks are green, but it is not authored by ${agent || 'the agent account'}. Merge it yourself.`,
        true,
      );
      return;
    }
    const origin = this.store.state.prOrigin[`${p.repo}#${p.number}`];
    const meta = origin ? this.live(origin) : null;
    if (!meta) {
      await this.notify(
        'main',
        `PR ${p.url} is approved and all required checks are green, but no session of mine is known to have authored it. Merge it yourself.`,
        true,
      );
      return;
    }
    const msg = `PR ${p.url} is approved and all required checks are green: merge it with a rebase merge.`;
    try {
      await this.toSession(meta, msg, { raw: true, typing: true }); // starts a stopped session; not user text, so no sort-key change
    } catch (e) {
      this.log.error('merge instruction', { id: meta.id, detail: full(e) });
      const key = `${p.repo}#${p.number}@${p.headSha}`;
      const fails = (this.mergeFails.get(key) ?? 0) + 1;
      this.mergeFails.set(key, fails);
      const giveUp = fails >= MAX_MERGE_TRIES;
      if (!giveUp) this.prFeed?.forget(key); // the next poll signals again
      this.store.state.announcedPrs = this.prFeed?.announced() ?? this.store.state.announcedPrs;
      this.store.save();
      // One notice on the first failure and one when giving up; the retries in between are silent.
      if (fails === 1 || fails === MAX_MERGE_TRIES)
        await this.notify(
          meta.id,
          giveUp
            ? `Could not reach the session to merge ${p.url} after ${fails} tries. Giving up: merge it yourself.`
            : `Could not reach the session to merge ${p.url} (approved, checks green). Merge it yourself; I will keep trying quietly.`,
          true,
        );
      return;
    }
    this.mergeFails.delete(`${p.repo}#${p.number}@${p.headSha}`);
    this.addChat({ threadId: meta.id, role: 'inject', text: msg });
    await this.safe('say', () =>
      this.chat.say(meta.id, { text: `🔀 ${p.url} is approved and green: asked this session to merge it.` }),
    );
  }

  private async checkDrop(): Promise<void> {
    if (!this.settings.drop) return;
    const url = this.settings.drop.url.replace(/\/+$/, '');
    const probe =
      this.deps.dropHealth ?? (async () => (await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(3000) })).ok);
    const up = (await this.safe('drop health', probe)) ?? false;
    if (up !== this.dropUp) {
      this.healthEdge('drop', up);
      this.dropUp = up;
      this.publish();
    }
  }

  // ---------- HubApi: board actions ----------
  async answer(threadId: string, requestId: string, answers: Record<string, string>): Promise<boolean> {
    try {
      await this.runner.answer(threadId, requestId, answers);
      return true;
    } catch (e) {
      if (e instanceof RunnerError && (e.status === 409 || e.status === 404)) return false;
      throw e;
    }
  }

  private async interrupt(threadId: string): Promise<void> {
    try {
      await this.runner.interrupt(threadId);
    } catch (e) {
      if (!(e instanceof RunnerError && (e.status === 409 || e.status === 404))) throw e;
    }
  }

  cancelSchedule(id: number): boolean {
    return this.schedules.cancel(id);
  }
  restoreSchedule(id: number): boolean {
    return this.schedules.restore(id);
  }
  setTodoDone(id: number, done: boolean): boolean {
    return done ? this.todos.complete(id) : this.todos.reopen(id);
  }

  async voice(threadId: string, bytes: Uint8Array): Promise<void> {
    if (!this.hasThread(threadId)) throw new VoiceError(404, 'unknown thread');
    if (bytes.length > media.MAX_AUDIO_BYTES) throw new VoiceError(413, 'audio too large');
    const kind = media.sniffAudio(bytes);
    if (!kind) throw new VoiceError(415, 'unsupported audio');
    if (!this.voiceLimit.take(threadId))
      throw new VoiceError(429, 'too many voice messages: try again in a few minutes');
    const saved = media.saveBytes(
      media.quarantineDir(this.settings.quarantineRoot, `voice-${threadId}`),
      `voice.${kind}`,
      bytes,
    );
    const bubble = this.addChat({ threadId, role: 'voice', text: '🎙 transcribing…', pending: true, origin: 'web' });
    this.track(
      (async () => {
        try {
          const transcript = await (
            this.deps.transcribe ?? ((f: string) => media.transcribe(f, { command: this.settings.transcribeCommand }))
          )(saved.path);
          fs.rmSync(saved.path, { force: true });
          this.updateChat(threadId, bubble.id, { pending: false, text: `🎙 ${transcript}` });
          const r = await this.handle(
            { threadId, text: `[voice message transcript] ${transcript}`, origin: 'web' },
            false,
          );
          void r; // handle() already recorded any text result
        } catch (e) {
          this.log.error('voice', { detail: full(e) });
          this.updateChat(threadId, bubble.id, { pending: false, text: `🎙 ⚠ ${short(e)}` });
        } finally {
          fs.rmSync(saved.path, { force: true });
        }
      })(),
    );
  }

  async saveUpload(
    threadId: string,
    name: string,
    bytes: Uint8Array,
  ): Promise<{ handle: string; name: string; size: number; sha256: string }> {
    if (!this.hasThread(threadId)) throw new Error('unknown thread');
    if (bytes.length > MAX_UPLOAD_BYTES) throw new Error('file too large for the hub: use the drop');
    const { path: saved, ...info } = media.saveBytes(
      media.quarantineDir(this.settings.quarantineRoot, `upload-${threadId}`),
      name,
      bytes,
    );
    const handle = crypto.randomUUID();
    this.uploads.set(handle, saved);
    if (this.uploads.size > MAX_UPLOAD_HANDLES) {
      const old = this.uploads.keys().next().value!;
      const f = this.uploads.get(old)!;
      this.uploads.delete(old);
      fs.rmSync(f, { force: true }); // evicted unused: nobody can attach it any more
    }
    return { handle, ...info };
  }

  dropConfigured(): boolean {
    return !!this.settings.drop && !!this.dropSecret;
  }

  dropToken(
    threadId: string,
    op: 'upload' | 'read',
    file?: { name: string; size: number; sha256?: string },
  ): { url: string; token: string; folder: string } | null {
    const drop = this.settings.drop;
    if (!drop || !this.dropSecret) return null;
    const folder = threadId === 'main' ? 'Main' : this.live(threadId) ? (this.folders.get(threadId) ?? null) : null;
    if (!folder) return null;
    return issueDropToken({
      secret: this.dropSecret,
      url: drop.url,
      op,
      thread: threadId,
      folder,
      ...(file ? { file } : {}),
      ...(this.settings.board.origin ? { origin: this.settings.board.origin } : {}),
      now: this.clock.now(),
    });
  }
}

// Shared contracts between the hub's parts. The service owns state; the Discord adapter, the web server and the runner client
// are plug-ins around it. Every plug-in is replaceable by a fake in tests (see testkit/).

// ---------- runner (contract: discord-agent-runner docs/architecture/api.md) ----------
export type SessionState = 'running' | 'pending' | 'stopped';
/** What the board and Discord show: the runner's 'stopped' splits into idle (process alive, no work) and stopped (no process). */
export type ThreadState = SessionState | 'idle';

export interface Question {
  requestId: string;
  questions: {
    question: string;
    header: string;
    multiSelect: boolean;
    options: { label: string; description: string }[];
  }[];
}

export interface RunnerSession {
  key: string;
  sessionId: string;
  state: SessionState;
  question: Question | null;
  model: string;
  cwd: string;
  live: boolean;
  background: number;
  lastUserMessageAt: string | null;
  lastActivityAt: string | null;
  contextPercent: number | null;
  queued: number;
}

export type RunnerEvent = { seq: number; t: string; key: string } & (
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

/** A rejected browser voice upload; status is the HTTP status the web layer answers with. */
export class VoiceError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** HTTP error from the runner (status 409 = no such open question, 410 = replay buffer too old, ...). */
export class RunnerError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface RunnerPort {
  health(): Promise<boolean>;
  listSessions(): Promise<RunnerSession[]>;
  putSession(
    key: string,
    body: { model: string; cwd: string; appendSystemPrompt?: string; sessionId?: string },
  ): Promise<RunnerSession>;
  send(key: string, text: string, attachments?: string[]): Promise<void>;
  answer(key: string, requestId: string, answers: Record<string, string>): Promise<void>;
  interrupt(key: string): Promise<void>;
  stop(key: string): Promise<void>;
  remove(key: string): Promise<void>;
  /** Streams events with seq > since to onEvent until the stream ends or signal aborts. Rejects with RunnerError(410) when since is too old. */
  events(
    since: number | undefined,
    onEvent: (e: RunnerEvent) => void,
    signal: AbortSignal,
    onOpen?: () => void, // called once the stream response has opened with a non-error status
  ): Promise<void>;
}

// ---------- board model (what the service publishes to the browser) ----------
export interface BoardSession {
  id: string; // Discord thread id (= runner key)
  name: string; // thread name without status icons
  state: ThreadState;
  asking: boolean; // an AskUserQuestion is open (the hourglass prefix in Discord)
  model: string;
  lastUserMessageAt: number | null; // ms; the only sort key inside a group
  scheduleCount: number; // open schedules
  todoCount: number; // open to-dos
  background: number;
  review?: string; // reviewKey for !review threads
  folder: string; // drop folder name for the thread (see util/folder-name.ts)
  contextPercent: number | null; // share of the context window in use (runner mirror); null until reported
}

export interface ScheduleItem {
  id: number;
  kind: 'session' | 'remind';
  threadId: string; // a thread id, or 'main'
  due: number; // ms epoch
  text: string;
  status: 'open' | 'fired' | 'cancelled' | 'failed'; // failed: out of retries, kept until restored or cancelled
  closedAt?: number; // ms epoch; set when fired or cancelled (kept one hour for the "Show last hour" list)
  tries?: number;
}

export interface TodoItem {
  id: number;
  threadId: string; // a thread id, or 'main'
  text: string;
  created: number;
  done?: number; // ms epoch when completed (kept one hour for the popover, 30 days for `!todo done`)
}

export type PrState = 'ready' | 'pending' | 'reviewing' | 'editing' | 'approved';

export interface PrCard {
  key: string; // owner/repo#n
  url: string;
  repo: string;
  number: number;
  title: string;
  state: PrState;
  tag: string; // short label in the card ('agent clean', 'queued', 'checks failing', ...)
  tone: 'g' | 'y' | 'b' | 'pu' | ''; // tag colour as in the mock
  detail: string; // second line ('updated 6m', 'sha 5e3c217', 'sent back 22m ago')
  updatedAt: number;
}

export interface Quota {
  percentLeft: number;
  resetsAt: number | null;
  label: string; // '7-day'
}

export interface BoardState {
  now: number;
  main: { name: 'Main' };
  sessions: BoardSession[]; // unsorted; the page groups and sorts
  schedules: ScheduleItem[]; // open, plus fired/cancelled from the last hour
  todos: TodoItem[]; // open, plus done from the last hour
  prs: PrCard[];
  quota: Quota | null; // null = hide
  health: { runner: boolean; discord: boolean; drop: boolean | null };
}

export interface ChatMessage {
  id: string;
  threadId: string; // thread id or 'main'
  role: 'user' | 'assistant' | 'system' | 'inject' | 'voice' | 'question';
  text: string;
  t: number; // ms epoch
  origin?: 'web' | 'discord';
  pending?: boolean; // voice bubble waiting for its transcript
  files?: { name: string; path: string; size?: number; sha256?: string }[];
  question?: Question; // role 'question'
}

export type HubEvent =
  | { type: 'state'; state: BoardState }
  | { type: 'chat'; message: ChatMessage } // new message, or the same id again with updated fields (voice bubble resolved)
  | { type: 'typing'; threadId: string; on: boolean };

// ---------- command results ----------
export type CommandResult =
  | { kind: 'text'; text: string; failed?: boolean } // failed: the message was not delivered (the board keeps the draft)
  | { kind: 'schedules'; scope: string; items: ScheduleItem[]; byThread: boolean } // Discord renders Components V2 lists
  | { kind: 'todos'; scope: string; items: TodoItem[]; byThread: boolean; done: boolean }
  | { kind: 'none' };

// ---------- ports the service drives (Discord adapter implements ChatPort) ----------
export interface ChatPort {
  /** Creates a thread under the main channel; returns its id. */
  createThread(title: string): Promise<string>;
  /** Applies the status prefix (running/pending/stopped icon, hourglass when asking) to the thread name, skipping no-op renames. */
  /** Discord thread title: only slow-changing markers (paused, question, scheduled); live state is board-only (renames are rate limited). */
  setThreadStatus(threadId: string, s: { name: string; asking: boolean; scheduled: boolean }): Promise<void>;
  archiveThread(threadId: string): Promise<void>;
  /** Posts to a thread or to 'main'. mention: ping the owner. files: absolute paths to attach. */
  /** `skip`: leading chunks a failed attempt already delivered. A rejection may carry `sent`, the chunks delivered so far. */
  say(target: string, msg: { text: string; files?: string[]; mention?: boolean; skip?: number }): Promise<void>;
  /** Shows an open question (poll or buttons). The user's answer arrives through service.answer(). */
  ask(threadId: string, q: Question): Promise<void>;
  cancelAsk(threadId: string): Promise<void>;
  typing(threadId: string, on: boolean): void;
  /** Posts a rendered command result (lists with buttons). */
  sayResult(target: string, r: CommandResult): Promise<void>;
}

/** What the adapter hands the service for text typed (or transcribed) in Discord or the board. */
export interface Incoming {
  threadId: string; // thread id or 'main'
  text: string; // already prepared: voice transcribed, attachments saved and described
  origin: 'web' | 'discord';
  attachments?: string[]; // absolute paths the session may read
  threadName?: string; // the Discord channel name, used to register a hand-made thread
}

/** The service API used by the Discord adapter, the web server and the main entry point. */
export interface HubApi {
  setDiscordUp(up: boolean): void;
  snapshot(): BoardState;
  history(threadId: string): ChatMessage[];
  subscribe(fn: (e: HubEvent) => void): () => void;
  /** Ordinary text or a `!command`. Resolves when handled (not when the agent replied). */
  incoming(i: Incoming): Promise<CommandResult>;
  answer(threadId: string, requestId: string, answers: Record<string, string>): Promise<boolean>;
  stop(threadId: string): Promise<void>;
  cancelSchedule(id: number): boolean;
  restoreSchedule(id: number): boolean;
  setTodoDone(id: number, done: boolean): boolean;
  /** Voice recorded in the browser: shows a pending bubble, transcribes, delivers. Rejects over the limits. */
  voice(threadId: string, bytes: Uint8Array): Promise<void>;
  /** A file from the composer: saved under the quarantine folder; the opaque handle goes with the next message (as `attachments`, origin web). */
  saveUpload(
    threadId: string,
    name: string,
    bytes: Uint8Array,
  ): Promise<{ handle: string; name: string; size: number; sha256: string }>;
  /** Token + URL for the browser to talk to the drop (upload or read), or null when no drop is configured. */
  dropToken(
    threadId: string,
    op: 'upload' | 'read',
    file?: { name: string; size: number; sha256?: string },
  ): { url: string; token: string; folder: string } | null;
  /** True when threadId is "main" or a live thread id. */
  hasThread(threadId: string): boolean;
  dropConfigured(): boolean;
}

// ---------- board sign-in (web/auth.ts implements AuthPort; the adapter implements AuthNotifier) ----------
export interface SignInRequest {
  id: string;
  codes: [string, string, string]; // candidate codes shown as buttons, shuffled; one matches the board's pairing code
  userAgent: string; // unverified, from the requesting browser
  source: string; // remote address
  expiresAt: number;
}

export interface AuthNotifier {
  /** Posts the request with three code buttons and Deny; returns an opaque reference for deleteRequest. */
  postRequest(r: SignInRequest): Promise<string>;
  deleteRequest(ref: string): Promise<void>;
  /** Tells the owner (main channel) something about sign-in, e.g. the lockout. */
  notify(text: string): Promise<void>;
}

export interface AuthPort {
  /** The owner pressed a code button or Deny. */
  resolve(requestId: string, choice: { code: string } | { deny: true }): Promise<void>;
  /** !signin: clear lockout and hourly counters, reserve a fresh slot. */
  ownerRecover(): void;
  /** !signout-all: invalidate every board session. */
  signOutAll(): number;
}

// ---------- configuration (config.json next to secrets.env; see config.ts) ----------
export interface HubSettings {
  board: {
    host: string; // bind address
    port: number;
    tlsCert?: string; // paths
    tlsKey?: string;
    origin?: string; // public https origin for Origin checks, e.g. https://hub.home:8443
  };
  runner: { url: string; tokenFile?: string };
  drop?: { url: string; secretFile: string; folderRoot?: string };
  transcribeCommand: string[]; // argv with '{file}' placeholder
  quarantineRoot: string;
  sourceRoot: string;
  fileRoots: string[]; // roots for [[file:]] and assistant.file
  stateDir: string;
  maxLiveSessions: number;
  // GitHub identities: no defaults. Without both the PR feed is off; without githubUser review posts are not on anyone's behalf.
  githubUser?: string; // whose review requests drive the PR chips
  agentUser?: string; // the account that authors agent PRs
  prOwners: string[]; // users/orgs searched for PRs (default: githubUser and agentUser)
  // External locations (config.ts fills the defaults; each is checked when the command that needs it runs)
  reviewScriptsDir?: string; // holds pack-findings.ps1 (vendored in scripts/)
  claudePluginsFile?: string; // Claude's installed_plugins.json, used to find the review poster
  memoryScript?: string; // memory.ps1 named in the !dump prompt
  registryScript?: string; // registry.ps1 named in the !dump prompt
}

import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { VoiceError } from '../service/types.ts';
import type { HubApi, HubEvent } from '../service/types.ts';
import { RateLimit, MAX_AUDIO_BYTES } from '../service/media.ts';
import { makeLogGate } from '../util/log-dedupe.ts';
import { Auth, REQUEST_TTL } from './auth.ts';
import { HttpError, cookie, parseCookies, readBody, readJson, str } from './http.ts';
import { full } from '../util/errors.ts';
import type { Logger } from '../util/logger.ts';

const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const MAX_SSE = 50;
const PING_MS = 20_000;
const SESSION_COOKIE = 'hub_session';
const NONCE_COOKIE = 'hub_nonce';

export interface ServerSettings {
  host: string;
  port: number;
  tlsCert?: string;
  tlsKey?: string;
  origin?: string;
}

export interface ServerOptions {
  hub: HubApi;
  auth: Auth;
  settings: ServerSettings;
  /** The single exception to HTTPS-only: loopback, plain HTTP, no Secure cookie flag. */
  devInsecureLoopback?: boolean;
  publicDir?: string;
  /** Origin of the drop service, allowed in connect-src. */
  dropOrigin?: string;
  now?: () => number;
  /** Unexpected request failures (method and path only; never query or cookies). */
  log?: Logger;
}

const STATIC: Record<string, [string, string]> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/board.css': ['board.css', 'text/css; charset=utf-8'],
  '/board.js': ['board.js', 'text/javascript; charset=utf-8'],
  '/format.js': ['format.js', 'text/javascript; charset=utf-8'],
  '/markdown.js': ['markdown.js', 'text/javascript; charset=utf-8'],
  '/settings.js': ['settings.js', 'text/javascript; charset=utf-8'],
};

const ID = /^[\w-]{1,64}$/;

function fit(v: string, max: number): string {
  if (v.length > max) throw new HttpError(400, 'field too long');
  return v;
}

function bool(v: unknown): boolean {
  if (typeof v !== 'boolean') throw new HttpError(400, 'invalid field');
  return v;
}

export function createServer(o: ServerOptions) {
  const { hub, auth } = o;
  const dev = o.devInsecureLoopback === true;
  const now = o.now ?? Date.now;
  const secure = !dev;
  let tls: https.ServerOptions | undefined;
  if (!dev) {
    if (!o.settings.tlsCert || !o.settings.tlsKey) {
      throw new Error(
        'HTTPS is required: set board.tlsCert and board.tlsKey (or use --dev-insecure-loopback on 127.0.0.1)',
      );
    }
    if (!o.settings.origin)
      throw new Error(
        'board.origin is required (the exact https origin users open, e.g. https://hub.example:8443) unless --dev-insecure-loopback',
      );
    tls = { cert: fs.readFileSync(o.settings.tlsCert), key: fs.readFileSync(o.settings.tlsKey) };
  }
  const host = dev ? '127.0.0.1' : o.settings.host;
  const publicDir = o.publicDir ?? path.resolve(import.meta.dirname, 'public');
  let port = o.settings.port;

  const connect = ["'self'", o.dropOrigin].filter(Boolean).join(' ');
  // style-src allows inline styles because the board sets style attributes; scripts stay external-only.
  const csp = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    `connect-src ${connect}`,
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join('; ');

  const uploadLimit = new RateLimit(30, 10 * 60_000, now);
  const authLimit = new RateLimit(30, 60_000, now);
  const decodeSegment = (s: string): string => {
    try {
      return decodeURIComponent(s);
    } catch {
      throw new HttpError(400, 'bad url');
    }
  };
  let streams = 0;
  // Anything a client can trigger repeatedly is logged at most once a minute per key (status and address, stream cap, path).
  const logRefusal = makeLogGate(now);

  const allowedOrigins = (): string[] =>
    dev ? [`http://127.0.0.1:${port}`, `http://localhost:${port}`] : [o.settings.origin!];

  function send(
    res: http.ServerResponse,
    status: number,
    body: unknown,
    headers: Record<string, string | string[]> = {},
  ) {
    const data = JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(data),
      ...headers,
    });
    res.end(data);
  }

  async function requireThread(id: unknown): Promise<string> {
    const t = str(id, 64);
    if (!ID.test(t)) throw new HttpError(400, 'invalid thread');
    if (t !== 'main' && !hub.hasThread(t)) throw new HttpError(404, 'unknown thread');
    return t;
  }

  function events(req: http.IncomingMessage, res: http.ServerResponse, token: string | undefined) {
    if (streams >= MAX_SSE) {
      if (logRefusal('sse cap')) o.log?.warn('sse refused: stream cap reached', { streams, max: MAX_SSE });
      return send(res, 503, { error: 'too many streams' });
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    let closed = false;
    const write = (s: string) => {
      if (closed) return;
      if (res.writableLength > 1024 * 1024) {
        if (logRefusal('sse backpressure')) o.log?.warn('sse stopped: client not reading (backpressure)', { streams });
        return stop(); // client is not reading
      }
      res.write(s);
    };
    const emit = (e: HubEvent) => {
      if (e.type === 'state') write(`event: state\ndata: ${JSON.stringify(e.state)}\n\n`);
      else if (e.type === 'chat') write(`event: chat\ndata: ${JSON.stringify(e.message)}\n\n`);
      else write(`event: typing\ndata: ${JSON.stringify({ threadId: e.threadId, on: e.on })}\n\n`);
    };
    const unsub = hub.subscribe(emit);
    streams++; // only once subscribed: a throwing subscribe must not leak a stream slot
    const unwatch = auth.onRevoke(() => {
      if (!auth.validate(token, false)) stop(); // sign-out ends the stream now, not at the next ping
    });
    const timer = setInterval(() => {
      if (!auth.validate(token, false)) return stop();
      write(': ping\n\n');
    }, PING_MS);
    timer.unref();
    function stop() {
      if (closed) return;
      closed = true;
      streams--;
      clearInterval(timer);
      unsub();
      unwatch();
      res.end();
    }
    req.on('close', stop);
    emit({ type: 'state', state: hub.snapshot() });
  }

  async function route(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://x');
    const p = url.pathname;
    const method = req.method ?? 'GET';
    const cookies = parseCookies(req.headers.cookie);
    const source = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');

    if (method === 'GET' && p in STATIC) {
      const [file, type] = STATIC[p]!;
      let data: Buffer;
      try {
        data = fs.readFileSync(path.join(publicDir, file));
      } catch {
        throw new HttpError(404, 'not found');
      }
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': data.length, 'Cache-Control': 'no-cache' });
      res.end(data);
      return;
    }
    // liveness (always 200 while the process serves) with the dependency states; readiness is 503 while one is down
    if (method === 'GET' && (p === '/healthz' || p === '/readyz')) {
      const h = hub.snapshot().health;
      const ready = h.runner && h.discord && h.drop !== false;
      if (p === '/healthz') return send(res, 200, { ok: true, ...h });
      return send(res, ready ? 200 : 503, { ready, ...h });
    }

    if (method === 'POST') {
      const origin = req.headers.origin;
      if (typeof origin !== 'string' || !allowedOrigins().includes(origin)) throw new HttpError(403, 'bad origin');
    }

    if (p.startsWith('/auth/')) {
      if (method === 'POST' && p === '/auth/request') {
        await readJson(req, 4096);
        if (!authLimit.take(source)) throw new HttpError(429, 'too many requests');
        const r = await auth.request(source, String(req.headers['user-agent'] ?? ''));
        if (!r.ok) {
          const body: Record<string, unknown> = { error: r.error, retryAfterS: r.retryAfterS };
          if (r.locked) body.locked = true;
          return send(res, r.status, body, { 'Retry-After': String(r.retryAfterS) });
        }
        return send(
          res,
          200,
          { requestId: r.requestId, pairingCode: r.pairingCode, expiresAt: r.expiresAt },
          { 'Set-Cookie': cookie(NONCE_COOKIE, r.nonce, { path: '/auth', maxAge: REQUEST_TTL / 1000, secure }) },
        );
      }
      if (method === 'GET' && p === '/auth/status') {
        const s = auth.status(url.searchParams.get('requestId') ?? '', cookies[NONCE_COOKIE]);
        const headers: string[] = [];
        if (s.token) {
          headers.push(cookie(SESSION_COOKIE, s.token, { path: '/', maxAge: Math.floor(auth.maxMs / 1000), secure }));
          headers.push(cookie(NONCE_COOKIE, '', { path: '/auth', maxAge: 0, secure }));
        }
        return send(
          res,
          200,
          s.retryAfterS ? { status: s.status, retryAfterS: s.retryAfterS } : { status: s.status },
          headers.length ? { 'Set-Cookie': headers } : {},
        );
      }
      if (method === 'POST' && p === '/auth/signout') {
        auth.signOut(cookies[SESSION_COOKIE]);
        return send(
          res,
          200,
          { ok: true },
          { 'Set-Cookie': cookie(SESSION_COOKIE, '', { path: '/', maxAge: 0, secure }) },
        );
      }
      throw new HttpError(404, 'not found');
    }

    if (!p.startsWith('/api/')) throw new HttpError(404, 'not found');
    const token = cookies[SESSION_COOKIE];
    const sid = auth.validate(token);
    if (!sid) throw new HttpError(401, 'signin');

    if (method === 'GET') {
      if (p === '/api/me') return send(res, 200, { ok: true });
      if (p === '/api/state') return send(res, 200, hub.snapshot());
      if (p === '/api/events') return events(req, res, token);
      const m = /^\/api\/chat\/([^/]+)$/.exec(p);
      if (m) return send(res, 200, hub.history(await requireThread(decodeSegment(m[1]!))));
      throw new HttpError(404, 'not found');
    }
    if (method !== 'POST') throw new HttpError(404, 'not found');

    if (p === '/api/voice' || p === '/api/upload') {
      const voice = p === '/api/voice';
      const threadId = await requireThread(url.searchParams.get('threadId'));
      const name = voice ? '' : str(url.searchParams.get('name'), 255);
      if (!voice && !uploadLimit.canTake(sid)) throw new HttpError(429, 'rate limit'); // before the body is read; consumed once accepted
      const body = await readBody(req, voice ? MAX_AUDIO_BYTES : MAX_UPLOAD_BYTES);
      if (body.length === 0) throw new HttpError(400, 'empty body');
      if (voice) {
        try {
          await hub.voice(threadId, body); // sniffing and the rate limit live in the hub
        } catch (e) {
          throw e instanceof VoiceError ? new HttpError(e.status, e.message) : e;
        }
        return send(res, 200, { ok: true });
      }
      if (!uploadLimit.take(sid)) throw new HttpError(429, 'rate limit'); // concurrent uploads can pass the early check
      try {
        return send(res, 200, await hub.saveUpload(threadId, name, body));
      } catch (e) {
        uploadLimit.refund(sid); // a failed save costs no quota
        throw e;
      }
    }

    const b = await readJson(req);
    if (p === '/api/send') {
      const threadId = await requireThread(b.threadId);
      const text = str(b.text, 100_000);
      let attachments: string[] | undefined;
      if (b.attachments !== undefined) {
        if (!Array.isArray(b.attachments) || b.attachments.length > 20) throw new HttpError(400, 'invalid attachments');
        attachments = b.attachments.map((a) => str(a, 1024));
      }
      const result = await hub.incoming({ threadId, text, origin: 'web', attachments });
      // delivered=false: nothing reached the session (the upload handles stay valid), so the board keeps the draft
      return send(res, 200, { ok: true, delivered: !(result.kind === 'text' && result.failed), result });
    }
    if (p === '/api/answer') {
      const threadId = await requireThread(b.threadId);
      const a = b.answers;
      if (typeof a !== 'object' || a === null || Array.isArray(a)) throw new HttpError(400, 'invalid answers');
      const answers: Record<string, string> = {};
      // refused, never cut: a shortened answer would reach the session as if it were what the user typed
      for (const [k, v] of Object.entries(a)) answers[fit(k, 500)] = typeof v === 'string' ? fit(v, 5000) : '';
      return send(res, 200, { ok: await hub.answer(threadId, str(b.requestId, 200), answers) });
    }
    if (p === '/api/stop') {
      await hub.stop(await requireThread(b.threadId));
      return send(res, 200, { ok: true });
    }
    let m = /^\/api\/schedule\/(\d{1,12})\/(cancel|restore)$/.exec(p);
    if (m) {
      const id = Number(m[1]);
      return send(res, 200, { ok: m[2] === 'cancel' ? hub.cancelSchedule(id) : hub.restoreSchedule(id) });
    }
    m = /^\/api\/todo\/(\d{1,12})\/done$/.exec(p);
    if (m) return send(res, 200, { ok: hub.setTodoDone(Number(m[1]), bool(b.done)) });
    if (p === '/api/drop-token') {
      const threadId = await requireThread(b.threadId);
      if (b.op !== 'upload' && b.op !== 'read') throw new HttpError(400, 'invalid op');
      let file: { name: string; size: number; sha256?: string } | undefined;
      if (b.file !== undefined) {
        const f = b.file as Record<string, unknown>;
        if (typeof f !== 'object' || f === null) throw new HttpError(400, 'invalid file');
        if (typeof f.size !== 'number' || !Number.isSafeInteger(f.size) || f.size < 0)
          throw new HttpError(400, 'invalid file');
        // optional: the drop hashes the stream itself (a browser cannot hash a multi-GB file in memory)
        const sha256 = f.sha256 === undefined ? undefined : str(f.sha256, 64);
        if (sha256 !== undefined && !/^[0-9a-f]{64}$/.test(sha256)) throw new HttpError(400, 'invalid file');
        file = { name: str(f.name, 255), size: f.size, ...(sha256 && { sha256 }) };
      }
      if (b.op === 'upload' && !file) throw new HttpError(400, 'file required for upload');
      if (!hub.dropConfigured()) throw new HttpError(404, 'no drop configured');
      const t = hub.dropToken(threadId, b.op, file);
      if (!t) throw new HttpError(404, 'thread has no drop folder');
      return send(res, 200, t);
    }
    throw new HttpError(404, 'not found');
  }

  const handler = (req: http.IncomingMessage, res: http.ServerResponse) => {
    res.setHeader('Content-Security-Policy', csp);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    if (!(req.method === 'GET' && (req.url ?? '') in STATIC)) res.setHeader('Cache-Control', 'no-store');
    res.on('finish', () => {
      // every refusal is logged (the log is the operator's view); repeats per status and address are gated
      if (
        res.statusCode >= 400 &&
        res.statusCode < 500 &&
        logRefusal(`${res.statusCode} ${req.socket.remoteAddress ?? ''}`)
      )
        o.log?.warn('web refused', {
          status: res.statusCode,
          method: req.method,
          path: (req.url ?? '').split('?')[0],
          addr: req.socket.remoteAddress ?? '',
        });
    });
    route(req, res).catch((e: unknown) => {
      const path = (req.url ?? '').split('?')[0];
      if (res.headersSent) {
        // failed mid-response (SSE, streamed body): the client sees a cut connection, the log says why
        if (logRefusal(`500 ${path}`))
          o.log?.error('request failed after headers were sent', { method: req.method, path, detail: full(e) });
        return res.destroy();
      }
      if (e instanceof HttpError) return send(res, e.status, { error: e.message });
      if (logRefusal(`500 ${path}`)) o.log?.error('request failed', { method: req.method, path, detail: full(e) });
      send(res, 500, { error: 'internal error' });
    });
  };

  const server = tls ? https.createServer(tls, handler) : http.createServer(handler);
  const sweeper = setInterval(() => auth.sweep(), 10_000);
  sweeper.unref();

  return {
    listen(): Promise<{ host: string; port: number }> {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          const a = server.address();
          if (a && typeof a === 'object') port = a.port;
          resolve({ host, port });
        });
      });
    },
    close(): Promise<void> {
      clearInterval(sweeper);
      return new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

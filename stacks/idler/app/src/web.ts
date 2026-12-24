// Two servers. The page, behind the same login.py gate as Subfill (idler-login):
// every request except /healthz is checked with the gate's /auth, and /login
// and /logout are passed through to it. If the gate cannot be reached the
// page stays closed rather than open.
//
// And the status server, with no sign-in and on the docker network only, for
// Glance and Uptime Kuma: /status/<container> answers 200 while a container
// is awake or asleep on purpose, and 503 when it crashed; /status/sablier
// answers 503 when Sablier is down, since then no sleeping app can wake.
// home-proxy asks the same server about an editor (editors.ts): /ready/<app>
// wakes it and says whether it is up, /opening/<app> is the page that waits
// for it with the posted form, and /copy/<app>/<path> is what it last answered.
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Manager } from './manager.ts';
import { EDITORS } from './editors.ts';
import { IDLE_CHOICES } from './plan.ts';
import { renderOpening } from './views/opening.ts';
import { renderPage } from './views/page.ts';

export type WebDeps = { manager: Manager; loginUrl: string; homeDomain: string; fetcher?: typeof fetch; meminfo?: () => { total: number; available: number } | null };

function send(res: ServerResponse, status: number, body: string | Buffer, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(body);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  send(res, status, JSON.stringify(body), { 'content-type': 'application/json' });
}

async function readBody(req: IncomingMessage, limit: number): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new Error('too large');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function safeBack(location: string | null): string {
  return location && location.startsWith('/') && !location.startsWith('//') ? location : '/login';
}

export function stateJson(deps: WebDeps): Record<string, unknown> {
  const m = deps.manager;
  const byName = m.byName();
  const apps = m.apps();
  const containers = m.containers.map((c) => {
    const app = m.appOf(c.name);
    return {
      name: c.name,
      project: c.project,
      service: c.service,
      state: c.state,
      health: c.health,
      exitCode: c.exitCode,
      status: m.statusOf(c.name).text,
      memory: m.memory[c.name] ?? null,
      lastMemory: m.state.lastMemory[c.name] ?? null,
      app: app?.id ?? null,
      locked: app ? null : m.lockOf(c),
      editor: c.name in EDITORS,
      since: c.state === 'running' ? c.startedAt : c.finishedAt,
    };
  });
  let saving = 0;
  for (const app of apps) {
    for (const mem of app.members) {
      const c = byName.get(mem.container);
      if (c && c.state !== 'running') saving += m.state.lastMemory[mem.container] ?? 0;
    }
  }
  return {
    now: Date.now(),
    homeDomain: deps.homeDomain,
    refreshedAt: m.refreshedAt,
    refreshError: m.refreshError,
    sablier: m.sablierOk,
    memory: deps.meminfo?.() ?? null,
    saving,
    idleChoices: IDLE_CHOICES,
    containers,
    groups: m.groups(),
    apps: apps.map((a) => ({
      id: a.id,
      project: a.project,
      idle: a.idle,
      pageOnly: a.pageOnly ?? false,
      editor: a.id in EDITORS,
      members: a.members.map((x) => x.container),
      addresses: a.addresses.map((x) => (x.kind === 'name' ? { kind: 'name', label: `${x.name}.${deps.homeDomain}`, href: `https://${x.name}.${deps.homeDomain}/` } : { kind: 'port', label: `port ${x.port}`, href: null })),
      problems: m.problemsOf(a),
      // Shown without a Repair button: only the owner can bring the folder back.
      blocked: m.folderGone(a),
    })),
    // Left with sleep labels and no app: nothing wakes them until repaired.
    orphans: m.orphans().map((o) => o.container),
    jobs: m.jobs,
  };
}

type Result = { problem: string } | { job: { id: number } };
function answer(res: ServerResponse, r: Result): void {
  if ('problem' in r) sendJson(res, 409, { error: r.problem });
  else sendJson(res, 202, { job: r.job.id });
}

export function makePageHandler(deps: WebDeps): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const fetcher = deps.fetcher ?? fetch;
  const gate = deps.loginUrl.replace(/\/+$/, '');
  const m = deps.manager;

  async function passToGate(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = req.method === 'POST' ? await readBody(req, 65536) : undefined;
    const headers: Record<string, string> = {};
    for (const h of ['cookie', 'content-type']) if (req.headers[h]) headers[h] = String(req.headers[h]);
    const r = await fetcher(`${gate}${req.url}`, { method: req.method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(10_000) });
    const out: Record<string, string> = { 'content-type': r.headers.get('content-type') ?? 'text/html; charset=utf-8' };
    for (const h of ['location', 'set-cookie']) {
      const v = r.headers.get(h);
      if (v) out[h] = v;
    }
    send(res, r.status, await r.text(), out);
  }

  async function signedIn(req: IncomingMessage): Promise<{ ok: true } | { ok: false; redirect: string }> {
    const r = await fetcher(`${gate}/auth`, {
      headers: { cookie: String(req.headers.cookie ?? ''), 'x-forwarded-uri': req.url ?? '/' },
      signal: AbortSignal.timeout(10_000),
    });
    if (r.status === 200) return { ok: true };
    return { ok: false, redirect: safeBack(r.headers.get('x-login-redirect')) };
  }

  return async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://idler');
    const p = url.pathname;
    try {
      if (p === '/healthz') return send(res, 200, 'ok\n');
      if (p === '/login' || p.startsWith('/login?') || p === '/logout') return await passToGate(req, res);
      let auth: Awaited<ReturnType<typeof signedIn>>;
      try {
        auth = await signedIn(req);
      } catch {
        return send(res, 503, 'The sign-in gate (idler-login) does not answer, so the page stays closed.\n');
      }
      if (!auth.ok) {
        if (p.startsWith('/api/')) return sendJson(res, 401, { error: 'signed out', login: auth.redirect });
        return send(res, 302, '', { location: auth.redirect });
      }
      if (req.method === 'GET' && p === '/') return send(res, 200, renderPage(), { 'content-type': 'text/html; charset=utf-8' });
      if (req.method === 'GET' && p === '/api/state') return sendJson(res, 200, stateJson(deps));
      if (req.method === 'GET' && p === '/api/preview') {
        const pv = m.preview(url.searchParams.get('container') ?? '');
        return pv ? sendJson(res, 200, pv) : sendJson(res, 404, { error: 'no such container' });
      }
      if (req.method === 'GET') return send(res, 404, 'not found\n');
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
      // A custom header a cross-site form cannot send: with the cookie being
      // SameSite=Lax this is belt and braces against a forged click.
      if (req.headers['x-idler'] !== '1') return sendJson(res, 403, { error: 'missing X-Idler header' });
      let body: Record<string, unknown>;
      try {
        const parsed = JSON.parse((await readBody(req, 16384)) || '{}');
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error();
        body = parsed as Record<string, unknown>;
      } catch {
        return sendJson(res, 400, { error: 'the body must be a JSON object' });
      }
      const id = typeof body.app === 'string' ? body.app : '';
      const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
      if (p === '/api/enable') {
        return answer(res, m.enable({ container: String(body.container ?? ''), members: strings(body.members), addresses: strings(body.addresses), idle: String(body.idle ?? '') }));
      }
      if (p === '/api/disable') return answer(res, m.disable(id));
      if (p === '/api/page-only') {
        if (typeof body.pageOnly !== 'boolean') return sendJson(res, 400, { error: 'pageOnly must be true or false' });
        return answer(res, m.setPageOnly(id, body.pageOnly));
      }
      if (p === '/api/idle') return answer(res, m.setIdle(id, String(body.idle ?? '')));
      if (p === '/api/wake') return answer(res, m.wake(id));
      if (p === '/api/keep') {
        const hours = Number(body.hours);
        if (![1, 4, 12, 24].includes(hours)) return sendJson(res, 400, { error: 'hours must be 1, 4, 12 or 24' });
        return answer(res, m.wake(id, `${hours}h`));
      }
      if (p === '/api/sleep') return answer(res, m.sleepNow(id));
      if (p === '/api/include') return answer(res, m.include(id));
      if (p === '/api/repair') return answer(res, m.repair(id));
      if (p === '/api/repair-stack') return answer(res, m.repairStack(String(body.container ?? ''), body.closed === true));
      return sendJson(res, 404, { error: 'no such action' });
    } catch (err) {
      return send(res, 500, `Something went wrong: ${(err as Error).message}\n`);
    }
  };
}

async function answerEditor(m: Manager, req: IncomingMessage, res: ServerResponse, what: string, id: string, rest: string): Promise<void> {
  if (what === 'copy') {
    const copy = m.copyOf(id, rest);
    return copy ? send(res, 200, copy.body, { 'content-type': copy.type }) : send(res, 404, 'no copy of that\n');
  }
  if (what === 'ready') {
    const r = await m.readyEditor(id);
    return send(res, r.code, `${r.text}\n`);
  }
  if (req.method !== 'POST' || !String(req.headers['content-type']).startsWith('application/x-www-form-urlencoded')) return send(res, 400, 'a posted form is needed\n');
  const nonce = randomBytes(16).toString('base64');
  const fields = [...new URLSearchParams(await readBody(req, 65536))];
  return send(res, 200, renderOpening(fields, nonce), {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; base-uri 'none'`,
  });
}

export function makeStatusHandler(m: Manager): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://idler');
    try {
      const editor = /^\/(ready|opening|copy)\/([A-Za-z0-9_.-]+)(\/.*)?$/.exec(url.pathname);
      if (editor) return await answerEditor(m, req, res, editor[1], editor[2], editor[3] ?? '');
    } catch (err) {
      return send(res, 500, `Something went wrong: ${(err as Error).message}\n`);
    }
    const match = /^\/status\/([A-Za-z0-9_.-]+)$/.exec(url.pathname);
    if (url.pathname === '/healthz') return send(res, 200, 'ok\n');
    if (!match) return send(res, 404, 'use /status/<container> or /status/sablier\n');
    if (match[1] === 'sablier') {
      const ok = await m.sablierHealthy();
      return send(res, ok ? 200 : 503, ok ? 'sablier ok\n' : 'sablier does not answer: sleeping apps cannot wake\n');
    }
    const s = m.appStatus(match[1]);
    return send(res, s.code, `${s.text}\n`);
  };
}

export function listen(handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>, port: number): Server {
  const server = createServer((req, res) => void handler(req, res));
  server.listen(port);
  return server;
}

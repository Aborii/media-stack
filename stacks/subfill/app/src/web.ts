// subfill's page: an overview of the nodes and the library's Arabic, the
// queue in the order it runs, every show with its episodes' subtitles, the
// films, every tracked item with its log, and the activity across them, with
// the buttons to pause a node, retry, skip or translate one now. The live
// parts refresh themselves every few seconds. The pages are in views/.
//
// The sign-in is the same login.py gate as Glances and OmniTools, run as
// subfill-login. Instead of a proxy in front, this server asks the gate itself:
// every request except /healthz and /api is checked with the gate's /auth, and
// /login and /logout are passed through to it. If the gate cannot be reached
// the page stays closed rather than open.
//
// /api is for Malak, which asks the owner whether to wake the PC, and offers
// the page's controls in chat: the queue and the shows to read, and the same
// item, show and node actions as the page's buttons. It takes a bearer token
// (SUBFILL_API_TOKEN) instead of a session, and is off when the token is not
// set.
import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { LibraryStore } from './library.ts';
import { fileFor, loadPair, type SubtitleDeps } from './subtitles.ts';
import type { Item, State, Store } from './store.ts';
import { canGoFirst, esc, GROUPS, itemOps, page, problemPage, renderSideNodes, sum } from './views/layout.ts';
import { renderActivity, renderItem, renderItems, renderMovies } from './views/lists.ts';
import { renderKpis, renderNodes, renderOverview } from './views/overview.ts';
import { renderQueue } from './views/queue.ts';
import { renderShow, renderShows } from './views/shows.ts';
import { renderSubtitles } from './views/subtitles.ts';
import { renderStats } from './views/stats.ts';
import { renderFixAll, renderTiming, renderTimingBody } from './views/timing.ts';
import { parseDay } from './stats.ts';
import type { Checker } from './checker.ts';
import { TimingStore } from './timingStore.ts';
import type { Status, View } from './views/view.ts';
import type { Worker } from './worker.ts';

export { esc };
export type { Status };

export type WebDeps = {
  store: Store;
  library: LibraryStore;
  worker: Pick<Worker, 'act' | 'exclude' | 'showFirst' | 'holdForPc' | 'releaseHolds' | 'markPcWoken'>;
  status: () => Status;
  // The timing page's buttons; without it the page only shows.
  checker?: Pick<Checker, 'requestFix' | 'undo' | 'requestFixAll' | 'stopFixes'>;
  // Pauses or resumes a node by name; returns a problem, or null.
  setNodePaused: (name: string, paused: boolean) => string | null;
  // Turns the PC on through the power client; returns a problem, or null.
  turnOnPc?: () => Promise<string | null>;
  loginUrl: string;
  // Where to read subtitles from, for the subtitles page; off without it.
  subtitles?: SubtitleDeps;
  apiToken?: string;
  fetcher?: typeof fetch;
  now?: () => number;
};

// The parts of a page /live can send fresh, and the page asking, for the
// buttons inside them to return to.
const LIVE_PARTS: Record<string, (v: View, back: string) => string> = { nodes: renderNodes, kpis: renderKpis, side: renderSideNodes, timing: renderTimingBody };

// What Malak reads to decide whether to ask about waking the PC.
export function summary(deps: WebDeps): Record<string, unknown> {
  const now = (deps.now ?? Date.now)();
  const counts = deps.store.counts();
  const held = deps.store.heldNow(now);
  return {
    ready: deps.store.readyCount(now),
    waiting: counts.waiting,
    translating: counts.translating,
    failed: counts.failed,
    held: held ? { key: held.key, title: held.title, until: held.held_until } : null,
    nodes: deps.status().nodes.map((n) => ({
      name: n.name,
      state: n.state,
      // Paused by the owner: a node still finishing its item says 'working'
      // until it is done, so the state alone does not tell.
      paused: n.paused,
      current: n.current ? { title: n.current.title, done: n.current.done, total: n.current.total } : null,
      // When its Ollama last answered, or null if it never has (a PC whose
      // subtitle Ollama is not installed yet): Malak asks only for one that has.
      lastSeen: n.lastSeen,
    })),
  };
}

// The item ops /api/item takes, and the show ops /api/show takes.
const ITEM_OPS = ['now', 'top', 'up', 'down', 'bottom', 'retry', 'skip', 'unskip', 'again'];
const SHOW_OPS = ['now', 'exclude', 'include'];

type QueueEntry = { key: string; title: string; state: State; note: string | null; seriesId: number | null; at: number; ops: string[] };

// The queue for Malak, list by list as the queue page shows it, each item
// with the ops it offers right now. `at` is when it is ready for the ready,
// retrying and waiting ones, when it last changed for the failed and skipped,
// and when it finished for the done.
function entryOf(deps: WebDeps, i: Item, at: number, place?: { first: boolean; last: boolean }): QueueEntry {
  return {
    key: i.key,
    title: i.title,
    state: i.state,
    note: i.note,
    seriesId: i.series_id,
    at,
    ops: itemOps(i, { marked: deps.store.isItemMarked(i.key), place }),
  };
}

export function queueJson(deps: WebDeps, limit: number): Record<string, unknown> {
  const now = (deps.now ?? Date.now)();
  const { store } = deps;
  const counts = store.counts();
  const readyTotal = store.readyCount(now);
  const entry = (i: Item, at: number, place?: { first: boolean; last: boolean }) => entryOf(deps, i, at, place);
  // One more than asked for, to know whether the last one shown is the last ready.
  const next = store.queue(now, limit + 1);
  const ready = next.slice(0, limit).map((i, n) => entry(i, i.eligible_at, { first: n === 0, last: n === next.length - 1 }));
  const skipped = store.skippedByOwner(limit);
  return {
    ready,
    readyTotal,
    retrying: store.retrying(now, limit).map((i) => entry(i, i.eligible_at)),
    retryingTotal: store.retryingCount(now),
    waiting: store.waitingSoonest(limit).map((i) => entry(i, i.eligible_at)),
    waitingTotal: counts.waiting,
    failed: store.inState('failed', limit).map((i) => entry(i, i.updated_at)),
    failedTotal: counts.failed,
    skipped: skipped.items.map((i) => entry(i, i.updated_at)),
    skippedTotal: skipped.total,
    done: store.recentlyFinished(limit).map((i) => entry(i, i.finished_at ?? i.updated_at)),
    doneTotal: counts.done,
  };
}

// One item for Malak, wherever it is: the list the queue would show it in,
// and for a ready one its place, so a move far down the queue still finds it.
// null when subfill does not track it.
export function itemJson(deps: WebDeps, key: string): Record<string, unknown> | null {
  const now = (deps.now ?? Date.now)();
  const item = deps.store.get(key);
  if (!item) return null;
  const ready = item.state === 'eligible' ? deps.store.readyPlace(key, now) : null;
  if (ready) {
    return {
      entry: entryOf(deps, item, item.eligible_at, { first: ready.place === 1, last: ready.place === ready.total }),
      list: 'ready',
      place: ready.place,
      readyTotal: ready.total,
    };
  }
  // An eligible item that is not ready is waiting on a retry, set aside by
  // its show's mark, or 'blocked': sharing its video with one being
  // translated, so it is done when that one is.
  const list =
    item.state !== 'eligible' ? item.state : item.eligible_at > now ? 'retrying' : deps.store.isItemMarked(key) ? 'marked' : 'blocked';
  const at = ['retrying', 'waiting'].includes(list) ? item.eligible_at : list === 'done' ? (item.finished_at ?? item.updated_at) : item.updated_at;
  return { entry: entryOf(deps, item, at), list };
}

// Every show for Malak, by title, with what is queued and what is missing.
// `canGoFirst` is the page's rule for "translate this show now"
// (views/layout.ts canGoFirst): something putFirst can move.
export function showsJson(deps: WebDeps): Record<string, unknown> {
  return {
    shows: deps.library.shows().map((s) => ({
      key: `series:${s.id}`,
      title: s.title,
      year: s.year,
      episodes: s.episodes,
      queued: sum(s.counts, GROUPS.queue),
      missing: s.excluded ? 0 : sum(s.counts, GROUPS.needs),
      excluded: s.excluded,
      canGoFirst: canGoFirst(s),
    })),
  };
}

// The ?limit of /api/queue: 1 to 50, 10 when not given; null when it is not.
function queueLimit(value: string | null): number | null {
  if (value === null || value === '') return 10;
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 50 ? n : null;
}

function readBody(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function send(res: ServerResponse, code: number, body: string, headers: Record<string, string> = {}): void {
  res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(body);
}

function sendJson(res: ServerResponse, code: number, body: unknown): void {
  send(res, code, JSON.stringify(body), { 'content-type': 'application/json; charset=utf-8' });
}

// Only ever send the browser back to a path on this site. Browsers read a
// backslash as a slash, so "/\evil.example" would leave it too.
export function safeBack(value: string | null): string {
  return value && value.startsWith('/') && !value.startsWith('//') && !value.includes('\\') ? value : '/';
}

// The bearer token, compared in constant time.
export function tokenMatches(header: string | undefined, token: string | undefined): boolean {
  if (!token || !header?.startsWith('Bearer ')) return false;
  const given = Buffer.from(header.slice('Bearer '.length));
  const wanted = Buffer.from(token);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

export function makeHandler(deps: WebDeps): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const fetcher = deps.fetcher ?? fetch;
  const gate = deps.loginUrl.replace(/\/+$/, '');
  const timing = new TimingStore(deps.store.db);
  const itemsOf = (key: string) => itemsOfWith(deps.library, key);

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

  async function api(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const path = url.pathname;
    if (!deps.apiToken) return sendJson(res, 404, { error: 'the API is off: SUBFILL_API_TOKEN is not set' });
    if (!tokenMatches(req.headers.authorization, deps.apiToken)) return sendJson(res, 401, { error: 'wrong or missing token' });
    if (req.method === 'GET' && path === '/api/summary') return sendJson(res, 200, summary(deps));
    if (req.method === 'GET' && path === '/api/queue') {
      const limit = queueLimit(url.searchParams.get('limit'));
      if (limit === null) return sendJson(res, 400, { error: 'limit must be a whole number from 1 to 50' });
      return sendJson(res, 200, queueJson(deps, limit));
    }
    if (req.method === 'GET' && path === '/api/shows') return sendJson(res, 200, showsJson(deps));
    if (req.method === 'GET' && path === '/api/item') {
      const found = itemJson(deps, url.searchParams.get('key') ?? '');
      return found ? sendJson(res, 200, found) : sendJson(res, 404, { error: 'no such item' });
    }
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
    let parsed: unknown;
    try {
      parsed = JSON.parse((await readBody(req, 4096)) || '{}');
    } catch {
      return sendJson(res, 400, { error: 'the body is not JSON' });
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return sendJson(res, 400, { error: 'the body must be a JSON object' });
    }
    const body = parsed as Record<string, unknown>;
    if (path === '/api/ask') {
      const minutes = Number(body.minutes);
      if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 24 * 60) return sendJson(res, 400, { error: 'minutes must be between 0 and 1440' });
      const held = deps.worker.holdForPc(minutes);
      return sendJson(res, 200, { held: held ? { key: held.key, title: held.title, until: held.held_until } : null });
    }
    if (path === '/api/answer') {
      if (body.answer === 'later') {
        deps.worker.releaseHolds();
        return sendJson(res, 200, { held: null });
      }
      if (body.answer === 'wake') {
        // The PC takes a minute or two to come up: the hold runs on from now.
        // The wake also lets the PC node hold its lease, for a PC that comes
        // up within the half hour.
        const minutes = Number(body.minutes ?? 10);
        deps.worker.markPcWoken(30);
        const held = deps.worker.holdForPc(Number.isFinite(minutes) && minutes > 0 ? Math.min(minutes, 1440) : 10);
        return sendJson(res, 200, { held: held ? { key: held.key, title: held.title, until: held.held_until } : null });
      }
      return sendJson(res, 400, { error: 'answer must be "wake" or "later"' });
    }
    // The same calls the page's buttons make; the worker logs each one.
    const acted = (problem: string | null) => (problem ? sendJson(res, 409, { error: problem }) : sendJson(res, 200, { ok: true }));
    if (path === '/api/item') {
      if (typeof body.key !== 'string' || !body.key) return sendJson(res, 400, { error: 'key must be an item key' });
      if (typeof body.op !== 'string' || !ITEM_OPS.includes(body.op)) return sendJson(res, 400, { error: `op must be one of ${ITEM_OPS.join(', ')}` });
      return acted(deps.worker.act(body.key, body.op));
    }
    if (path === '/api/show') {
      if (typeof body.key !== 'string' || !/^series:\d+$/.test(body.key)) return sendJson(res, 400, { error: 'key must be "series:<id>"' });
      if (typeof body.op !== 'string' || !SHOW_OPS.includes(body.op)) return sendJson(res, 400, { error: `op must be one of ${SHOW_OPS.join(', ')}` });
      const key = body.key;
      return acted(body.op === 'now' ? deps.worker.showFirst(key, itemsOf(key)) : deps.worker.exclude(key, body.op === 'exclude', itemsOf(key)));
    }
    if (path === '/api/node') {
      if (typeof body.name !== 'string' || !body.name) return sendJson(res, 400, { error: 'name must be a node name' });
      if (typeof body.paused !== 'boolean') return sendJson(res, 400, { error: 'paused must be true or false' });
      return acted(deps.setNodePaused(body.name, body.paused));
    }
    return sendJson(res, 404, { error: 'no such route' });
  }

  return async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://subfill.local');
    try {
      if (url.pathname === '/healthz') return send(res, 200, 'ok', { 'content-type': 'text/plain; charset=utf-8' });
      if (url.pathname.startsWith('/api/')) return await api(req, res, url);
      if (url.pathname.startsWith('/login') || url.pathname === '/logout') return await passToGate(req, res);

      let auth: Awaited<ReturnType<typeof signedIn>>;
      try {
        auth = await signedIn(req);
      } catch {
        return send(res, 503, problemPage('The sign-in service is not answering, so the page stays closed. Check the subfill-login container.'));
      }
      if (!auth.ok) return send(res, 302, '', { location: auth.redirect });

      if (req.method === 'POST' && url.pathname === '/action') {
        // The session cookie is SameSite=Lax, which already keeps other sites'
        // forms from posting here signed in; this refuses any that try.
        const origin = req.headers.origin;
        if (origin && new URL(origin).host !== req.headers.host) return send(res, 403, 'cross-site request refused');
        const form = new URLSearchParams(await readBody(req, 8192));
        const key = form.get('key') ?? '';
        const op = form.get('op') ?? '';
        const problem =
          op === 'pc-turn-on'
            ? deps.turnOnPc
              ? await deps.turnOnPc()
              : 'turning the PC on is not set up'
            : op === 'pause-node' || op === 'resume-node'
            ? deps.setNodePaused(key, op === 'pause-node')
            : op === 'exclude' || op === 'include'
              ? deps.worker.exclude(key, op === 'exclude', itemsOf(key))
              : TIMING_OPS.includes(op)
                ? await timingAction(deps, op, key)
              : op === 'show-now'
                ? deps.worker.showFirst(key, itemsOf(key))
                : deps.worker.act(key, op);
        if (problem) return send(res, 409, problemPage(problem, safeBack(form.get('back'))));
        return send(res, 303, '', { location: safeBack(form.get('back')) });
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'method not allowed');
      const v: View = { store: deps.store, library: deps.library, timing, status: deps.status(), now: (deps.now ?? Date.now)() };
      const q = url.searchParams;
      switch (url.pathname) {
        case '/':
          // The old page was the item list, filtered by these; a bookmark of it lands there.
          if (q.has('state') || q.has('q')) return send(res, 302, '', { location: `/items?${q}` });
          return send(res, 200, renderOverview(v));
        case '/queue':
          return send(res, 200, renderQueue(v));
        case '/shows':
          return send(res, 200, renderShows(v, q));
        case '/show': {
          const id = Number(q.get('id'));
          const html = Number.isSafeInteger(id) ? renderShow(v, id) : null;
          return html ? send(res, 200, html) : send(res, 404, notFound('No such show.', '/shows', 'All shows'));
        }
        case '/movies':
          return send(res, 200, renderMovies(v, q));
        case '/items':
          return send(res, 200, renderItems(v, q));
        case '/item': {
          const html = renderItem(v, q.get('key') ?? '');
          return html ? send(res, 200, html) : send(res, 404, notFound('No such item.', '/items', 'All items'));
        }
        case '/subtitles': {
          const item = deps.store.get(q.get('key') ?? '');
          if (!item || !deps.subtitles) return send(res, 404, notFound('No such item.', '/items', 'All items'));
          // HEAD asks only whether it is there: no reading the video for it.
          if (req.method === 'HEAD') return send(res, 200, '');
          return send(res, 200, renderSubtitles(v, item, await loadPair(item, deps.subtitles)));
        }
        case '/subtitles/file': {
          const item = deps.store.get(q.get('key') ?? '');
          const which = q.get('which');
          if (!item || !deps.subtitles || (which !== 'arabic' && which !== 'original')) {
            return send(res, 404, notFound('No such subtitle.', '/items', 'All items'));
          }
          if (req.method === 'HEAD') return send(res, 200, '', { 'content-type': 'application/x-subrip; charset=utf-8' });
          let file: { name: string; body: string };
          try {
            file = await fileFor(item, which, deps.subtitles);
          } catch (err) {
            return send(res, 404, problemPage(`Could not read that subtitle: ${(err as Error).message}.`, `/subtitles?key=${encodeURIComponent(item.key)}`));
          }
          return send(res, 200, file.body, {
            'content-type': 'application/x-subrip; charset=utf-8',
            'content-disposition': `attachment; filename="${file.name.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(file.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`,
          });
        }
        case '/timing/fix-all':
          return send(res, 200, renderFixAll(v, q));
        case '/timing':
          return send(res, 200, renderTiming(v, q));
        case '/stats': {
          // A day to look at: today unless one is asked for, and never the future.
          const asked = parseDay(q.get('day'));
          return send(res, 200, renderStats(v, asked !== null && asked <= v.now ? asked : v.now));
        }
        case '/activity':
          return send(res, 200, renderActivity(v));
        case '/live': {
          const wanted = (q.get('parts') ?? 'nodes,kpis').split(',').filter((p) => Object.hasOwn(LIVE_PARTS, p));
          const back = safeBack(q.get('back'));
          return sendJson(res, 200, Object.fromEntries(wanted.map((p) => [p, LIVE_PARTS[p](v, back)])));
        }
      }
      return send(res, 404, notFound('Not found.', '/', 'Overview'));
    } catch (err) {
      console.error('request failed', req.method, url.pathname, err);
      if (!res.headersSent) send(res, 500, problemPage(`Something went wrong: ${(err as Error).message}`));
    }
  };
}

const TIMING_OPS = ['fix-timing', 'undo-timing', 'fix-all-timing', 'stop-timing'];

async function timingAction(deps: WebDeps, op: string, key: string): Promise<string | null> {
  if (!deps.checker) return 'the timing check is not running';
  if (op === 'stop-timing') return deps.checker.stopFixes();
  if (op === 'fix-all-timing') {
    // "<how many the confirm page showed>:<the search it was for>"
    const m = key.match(/^(\d+):([^]{0,100})$/);
    return m ? deps.checker.requestFixAll(Number(m[1]), m[2]) : 'Fix all needs its confirm page';
  }
  const id = Number(key);
  if (!Number.isSafeInteger(id) || id < 1) return 'no such subtitle in the timing list';
  return op === 'fix-timing' ? deps.checker.requestFix(id) : deps.checker.undo(id);
}

// The items a show or film mark covers: the show's episodes, or the film.
function itemsOfWith(library: LibraryStore, key: string): string[] {
  const m = key.match(/^series:(\d+)$/);
  return m ? library.episodeKeys(Number(m[1])) : [key];
}

function notFound(message: string, back: string, label: string): string {
  return page({ title: 'subfill', body: `<p>${esc(message)} <a href="${back}">${esc(label)}</a></p>` });
}

export function startWeb(deps: WebDeps, port: number): Server {
  const handler = makeHandler(deps);
  const server = createServer((req, res) => void handler(req, res));
  server.listen(port);
  return server;
}

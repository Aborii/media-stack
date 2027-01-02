import assert from 'node:assert/strict';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { LibraryStore } from '../src/library.ts';
import { EXCLUDED_NOTE, Store, type Item } from '../src/store.ts';
import { TimingStore, type Check } from '../src/timingStore.ts';
import { itemOps, moveOps } from '../src/views/layout.ts';
import { esc, startWeb, type Status } from '../src/web.ts';

// The page runs on a loopback port; the sign-in gate is a fake fetch, so
// nothing leaves the machine.
const store = new Store(':memory:');
const library = new LibraryStore(store.db);
const acted: [string, string][] = [];
let gateUp = true;

const gate = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  if (!gateUp) throw new Error('connect ECONNREFUSED');
  const cookie = (init?.headers as Record<string, string>)?.cookie ?? '';
  if (url.pathname === '/auth') {
    return cookie.includes('subfill_session=good')
      ? new Response('ok', { status: 200 })
      : new Response('no', { status: 401, headers: { 'x-login-redirect': '/login?next=%2F' } });
  }
  if (url.pathname === '/login' && init?.method === 'POST') {
    return new Response('', { status: 302, headers: { location: '/', 'set-cookie': 'subfill_session=good; Path=/' } });
  }
  return new Response('<form>sign in</form>', { status: 200, headers: { 'content-type': 'text/html' } });
}) as typeof fetch;

const status: Status = {
  bazarrError: null,
  lastSync: null,
  model: 'translategemma:12b',
  nodes: [
    // Paused by the owner, still finishing its item.
    { name: 'mini', label: 'Mini (CPU)', state: 'working', paused: true, problem: null, current: { key: 'episode:9', title: 'Busy <i>one</i>', done: 3, total: 10, startedAt: 0 }, lease: null, lastSeen: 1 },
    { name: 'pc', label: 'PC (GPU)', state: 'offline', paused: false, problem: 'model translategemma:12b is not pulled into Ollama', current: null, lease: { held: false, error: null }, lastSeen: null },
  ],
};
const paused: [string, boolean][] = [];
const marks: [string, boolean, string[]][] = [];
const timed: [string, number][] = [];
const bulk: ([number, string] | 'stop')[] = [];
const holds: number[] = [];
const woken: number[] = [];
let released = 0;
export const API_TOKEN = 'secret-token';
const server = startWeb(
  {
    store,
    library,
    worker: {
      act: (key: string, op: string) => (acted.push([key, op]), key === 'bad' ? 'cannot do that' : null),
      holdForPc: (minutes: number) => (holds.push(minutes), store.get('episode:1')),
      releaseHolds: () => void released++,
      markPcWoken: (minutes: number) => void woken.push(minutes),
      exclude: (key: string, on: boolean, keys: string[]) => (marks.push([key, on, keys]), null),
      showFirst: (key: string, keys: string[]) => (marks.push([key, true, keys]), key === 'series:9' ? 'nothing in this show is waiting to be translated' : null),
    },
    checker: {
      requestFix: (id: number) => (timed.push(['fix', id]), id === 99 ? 'it is already being fixed' : null),
      undo: async (id: number) => (timed.push(['undo', id]), null),
      requestFixAll: (count: number, q: string) => (bulk.push([count, q]), count === 9 ? 'the list changed' : null),
      stopFixes: () => (bulk.push('stop'), null),
    },
    status: () => status,
    setNodePaused: (name: string, p: boolean) => (paused.push([name, p]), name === 'nope' ? 'no node called nope' : null),
    loginUrl: 'http://subfill-login:8000',
    apiToken: API_TOKEN,
    fetcher: gate,
  },
  0,
);
let base = '';

before(async () => {
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  store.insert({ key: 'episode:1', kind: 'episode', bazarr_id: 1, title: 'Show <b>1x01</b>', video_path: '/data/v.mkv', source_path: null, source_lang: null, out_path: null, state: 'failed', note: 'boom', eligible_at: 0 });
  store.log('episode:1', 'failed, giving up: boom');
  const sub = (code2: string, path: string | null) => ({ code2, path, forced: false, hi: false });
  library.replace(
    {
      series: [
        { id: 7, title: 'Show <b>bold</b>', year: '2020', path: '/data/library/tv/Show', ended: false },
        { id: 8, title: 'Empty', year: null, path: '/data/library/a<b/Empty', ended: true },
      ],
      entries: [
        { key: 'episode:1', kind: 'episode', id: 1, seriesId: 7, season: 1, episode: 1, title: 'Pilot <i>x</i>', path: '/data/v.mkv', subtitles: [sub('en', '/data/v.en.srt')], missing: ['ar'] },
        { key: 'episode:2', kind: 'episode', id: 2, seriesId: 7, season: 1, episode: 2, title: 'Second', path: '/data/v2.mkv', subtitles: [sub('ar', '/data/v2.ar.srt'), sub('en', null)], missing: [] },
        { key: 'movie:5', kind: 'movie', id: 5, seriesId: null, season: null, episode: null, title: 'A Film (1999)', path: '/data/f.mkv', subtitles: [], missing: ['ar'] },
      ],
    },
    'ar',
  );
});
after(() => server.close());

// The loopback page itself is reached with Node's own http client, since the
// global fetch is the no-network guard.
function call(path: string, opts: { method?: string; cookie?: string; body?: string; origin?: string; token?: string; json?: boolean } = {}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(base + path, {
      method: opts.method ?? 'GET',
      headers: {
        ...(opts.cookie ? { cookie: opts.cookie } : {}),
        ...(opts.origin ? { origin: opts.origin } : {}),
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
        ...(opts.body ? { 'content-type': opts.json ? 'application/json' : 'application/x-www-form-urlencoded' } : {}),
      },
    });
    req.on('response', (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end(opts.body);
  });
}

test('/healthz answers without a session', async () => {
  const r = await call('/healthz');
  assert.equal(r.status, 200);
});

test('everything else sends a stranger to the sign-in form', async () => {
  const r = await call('/');
  assert.equal(r.status, 302);
  assert.equal(r.headers.location, '/login?next=%2F');
  assert.equal((await call('/item?key=episode:1')).status, 302);
  assert.equal((await call('/action', { method: 'POST', body: 'key=episode:1&op=retry' })).status, 302);
  assert.equal(acted.length, 0);
});

test('the sign-in form and its answer pass through to the gate, cookie included', async () => {
  assert.match((await call('/login?next=%2F')).body, /sign in/);
  const r = await call('/login', { method: 'POST', body: 'username=a&password=b' });
  assert.equal(r.status, 302);
  assert.match(String(r.headers['set-cookie']), /subfill_session=good/);
});

test('signed in, the overview shows the nodes, problems and the library', async () => {
  const r = await call('/', { cookie: 'subfill_session=good' });
  assert.equal(r.status, 200);
  assert.match(r.body, /is not pulled into Ollama/);
  // The nodes panel: each node, its state, and what it is translating.
  assert.match(r.body, /Mini \(CPU\)/);
  assert.match(r.body, /PC \(GPU\)/);
  assert.ok(r.body.includes('Busy &#60;i&#62;one&#60;/i&#62;'));
  assert.match(r.body, /3 of 10 lines/);
  // The failed item needs a look, with its Retry.
  assert.ok(r.body.includes('Show &#60;b&#62;1x01&#60;/b&#62;'));
  assert.ok(!r.body.includes('<b>1x01</b>'));
  assert.match(r.body, />Retry</);
  assert.match(r.body, /<\/i><b>1<\/b>Arabic</);
});

test('the item list keeps its filters, and the old page address leads to it', async () => {
  const r = await call('/items', { cookie: 'subfill_session=good' });
  assert.ok(r.body.includes('Show &#60;b&#62;1x01&#60;/b&#62;'));
  const filtered = await call('/items?state=done', { cookie: 'subfill_session=good' });
  assert.match(filtered.body, /Nothing here/);
  const old = await call('/?state=done', { cookie: 'subfill_session=good' });
  assert.equal(old.status, 302);
  assert.equal(old.headers.location, '/items?state=done');
  const item = await call('/item?key=episode%3A1', { cookie: 'subfill_session=good' });
  assert.match(item.body, /failed, giving up: boom/);
  // It knows its show, and the subtitles beside the video.
  assert.match(item.body, /href="\/show\?id=7"/);
  assert.match(item.body, /S01E01/);
  assert.match(item.body, /class="chip" title="\/data\/v.en.srt">EN/);
  assert.equal((await call('/item?key=nope', { cookie: 'subfill_session=good' })).status, 404);
});

test('the shows list names each show, escaped, with its counts', async () => {
  const r = await call('/shows', { cookie: 'subfill_session=good' });
  assert.equal(r.status, 200);
  assert.ok(r.body.includes('Show &#60;b&#62;bold&#60;/b&#62;'));
  assert.ok(!r.body.includes('<b>bold</b>'));
  assert.match(r.body, /1 of 2 have Arabic/);
  assert.match(r.body, /Missing Arabic<span class="c">1</);
  assert.match(r.body, /Complete<span class="c">0</);
  const none = await call('/shows?f=complete', { cookie: 'subfill_session=good' });
  assert.match(none.body, /No show matches/);
  const searched = await call('/shows?q=nothing-like-it', { cookie: 'subfill_session=good' });
  assert.match(searched.body, /No show matches/);
  const bySearch = await call('/shows?q=SHOW', { cookie: 'subfill_session=good' });
  assert.match(bySearch.body, /href="\/show\?id=7"/);
});

test('a show page lists each episode with its subtitles and Arabic status', async () => {
  const r = await call('/show?id=7', { cookie: 'subfill_session=good' });
  assert.equal(r.status, 200);
  assert.match(r.body, /Season 1/);
  assert.ok(r.body.includes('Pilot &#60;i&#62;x&#60;/i&#62;'));
  assert.match(r.body, /S01E02/);
  // Episode 1: failed, with its Retry here too. Episode 2: human Arabic, English in the video.
  assert.match(r.body, /class="badge s-failed">failed/);
  assert.match(r.body, /class="badge s-human">Arabic/);
  assert.match(r.body, /EN <small>in video<\/small>/);
  assert.match(r.body, /name="back" value="\/show\?id=7"/);
  for (const bad of ['/show?id=999', '/show?id=abc', '/show']) {
    assert.equal((await call(bad, { cookie: 'subfill_session=good' })).status, 404, bad);
  }
});

test('films are listed and filtered by their Arabic', async () => {
  const r = await call('/movies', { cookie: 'subfill_session=good' });
  assert.match(r.body, /A Film \(1999\)/);
  assert.match(r.body, /missing, not looked at yet/);
  assert.match((await call('/movies?f=human', { cookie: 'subfill_session=good' })).body, /No film matches/);
  assert.match((await call('/movies?f=needs', { cookie: 'subfill_session=good' })).body, /A Film/);
});

test('the queue and the activity pages answer', async () => {
  const q = await call('/queue', { cookie: 'subfill_session=good' });
  assert.equal(q.status, 200);
  assert.match(q.body, /Nothing is ready to translate/);
  assert.match(q.body, /Failed/);
  const a = await call('/activity', { cookie: 'subfill_session=good' });
  assert.match(a.body, /failed, giving up: boom/);
});

test('actions run, and only send the browser back to this site', async () => {
  const r = await call('/action', { method: 'POST', cookie: 'subfill_session=good', body: 'key=episode%3A1&op=retry&back=https%3A%2F%2Fevil.example' });
  assert.equal(r.status, 303);
  assert.equal(r.headers.location, '/');
  assert.deepEqual(acted.at(-1), ['episode:1', 'retry']);
  const refused = await call('/action', { method: 'POST', cookie: 'subfill_session=good', body: 'key=bad&op=retry' });
  assert.equal(refused.status, 409);
  assert.match(refused.body, /cannot do that/);
});

test('a post from another site is refused even with the cookie', async () => {
  const before = acted.length;
  const r = await call('/action', { method: 'POST', cookie: 'subfill_session=good', origin: 'http://evil.example', body: 'key=episode%3A1&op=skip' });
  assert.equal(r.status, 403);
  assert.equal(acted.length, before);
});

test('with the gate down the page stays closed', async () => {
  gateUp = false;
  try {
    const r = await call('/', { cookie: 'subfill_session=good' });
    assert.equal(r.status, 503);
    assert.match(r.body, /stays closed/);
  } finally {
    gateUp = true;
  }
});

test('esc covers the HTML specials', () => {
  assert.equal(esc(`<a href="x">'&'</a>`), '&#60;a href=&#34;x&#34;&#62;&#39;&#38;&#39;&#60;/a&#62;');
});

test('the live refresh sends fresh nodes and counters, behind the sign-in', async () => {
  assert.equal((await call('/live')).status, 302);
  const r = await call('/live', { cookie: 'subfill_session=good' });
  assert.equal(r.status, 200);
  const j = JSON.parse(r.body) as { nodes: string; kpis: string };
  assert.match(j.nodes, /PC \(GPU\)/);
  assert.match(j.kpis, /Ready in the queue/);
  // Only the parts asked for, and none that do not exist.
  const one = JSON.parse((await call('/live?parts=nodes,nope', { cookie: 'subfill_session=good' })).body) as Record<string, string>;
  assert.deepEqual(Object.keys(one), ['nodes']);
});

test('a node is paused and resumed from the page', async () => {
  const p = await call('/action', { method: 'POST', cookie: 'subfill_session=good', body: 'key=pc&op=pause-node&back=%2F' });
  assert.equal(p.status, 303);
  await call('/action', { method: 'POST', cookie: 'subfill_session=good', body: 'key=pc&op=resume-node&back=%2F' });
  assert.deepEqual(paused.slice(-2), [['pc', true], ['pc', false]]);
  const bad = await call('/action', { method: 'POST', cookie: 'subfill_session=good', body: 'key=nope&op=pause-node' });
  assert.equal(bad.status, 409);
});

test('the API wants its token, not a session', async () => {
  assert.equal((await call('/api/summary')).status, 401);
  assert.equal((await call('/api/summary', { cookie: 'subfill_session=good' })).status, 401);
  assert.equal((await call('/api/summary', { token: 'wrong' })).status, 401);
  assert.equal((await call('/api/summary', { token: `${API_TOKEN}x` })).status, 401);
  const r = await call('/api/summary', { token: API_TOKEN });
  assert.equal(r.status, 200);
  const j = JSON.parse(r.body) as { ready: number; nodes: { name: string; state: string }[] };
  assert.equal(typeof j.ready, 'number');
  assert.deepEqual(
    j.nodes.map((n) => [n.name, n.state]),
    [
      ['mini', 'working'],
      ['pc', 'offline'],
    ],
  );
});

test('the API holds an item for the PC and lets it go', async () => {
  const ask = await call('/api/ask', { method: 'POST', token: API_TOKEN, json: true, body: JSON.stringify({ minutes: 10 }) });
  assert.equal(ask.status, 200);
  assert.equal(holds.at(-1), 10);
  const wake = await call('/api/answer', { method: 'POST', token: API_TOKEN, json: true, body: JSON.stringify({ answer: 'wake' }) });
  assert.equal(wake.status, 200);
  assert.equal(holds.at(-1), 10);
  const before = released;
  await call('/api/answer', { method: 'POST', token: API_TOKEN, json: true, body: JSON.stringify({ answer: 'later' }) });
  assert.equal(released, before + 1);
  assert.equal((await call('/api/ask', { method: 'POST', token: API_TOKEN, json: true, body: JSON.stringify({ minutes: -1 }) })).status, 400);
  assert.equal((await call('/api/answer', { method: 'POST', token: API_TOKEN, json: true, body: JSON.stringify({ answer: 'maybe' }) })).status, 400);
  assert.equal((await call('/api/ask', { method: 'POST', token: API_TOKEN, json: true, body: 'not json' })).status, 400);
  assert.equal((await call('/api/summary', { method: 'POST', token: API_TOKEN, json: true, body: '{}' })).status, 404);
  assert.equal((await call('/api/ask', { token: API_TOKEN })).status, 405);
});

test('the summary says a node is paused while it still finishes its item', async () => {
  const r = await call('/api/summary', { token: API_TOKEN });
  const { nodes } = JSON.parse(r.body) as { nodes: { name: string; state: string; paused: boolean }[] };
  assert.deepEqual(nodes.map((n) => [n.name, n.state, n.paused]), [['mini', 'working', true], ['pc', 'offline', false]]);
});

test('one item is found wherever it is, with its place when it is ready', async () => {
  const keys = ['ia', 'ib', 'ic', 'if', 'id'];
  try {
    put('ia', 'eligible', { priority: 3 });
    put('ib', 'eligible', { priority: 2 });
    put('ic', 'eligible', { priority: 1 });
    put('if', 'failed', { note: 'boom', updated_at: 7_000 });
    put('id', 'done', { finished_at: 9_000 });
    const get = async (key: string) => JSON.parse((await call(`/api/item?key=${encodeURIComponent(key)}`, { token: API_TOKEN })).body);
    const last = await get('ic');
    assert.deepEqual([last.list, last.place, last.readyTotal, last.entry.ops], ['ready', 3, 3, ['now', 'skip', 'top', 'up']]);
    // Ready in time but sharing its video with one being translated: it waits for that one, not for a retry.
    put('it', 'translating', { video_path: '/data/shared.mkv' });
    put('ish', 'eligible', { video_path: '/data/shared.mkv' });
    put('ilater', 'eligible', { eligible_at: Date.now() + 3_600_000 });
    try {
      assert.equal((await get('ish')).list, 'blocked');
      assert.equal((await get('ilater')).list, 'retrying');
      const q = JSON.parse((await call('/api/queue', { token: API_TOKEN })).body) as QueueBody;
      assert.deepEqual([q.retrying.map((e) => e.key), q.retryingTotal], [['ilater'], 1]);
    } finally {
      for (const k of ['it', 'ish', 'ilater']) store.remove(k);
    }
    const first = await get('ia');
    assert.deepEqual([first.place, first.entry.ops], [1, ['now', 'skip', 'down', 'bottom']]);
    const failed = await get('if');
    assert.deepEqual([failed.list, failed.place, failed.entry.ops, failed.entry.at], ['failed', undefined, ['retry', 'skip'], 7_000]);
    const done = await get('id');
    assert.deepEqual([done.list, done.entry.ops, done.entry.at], ['done', ['again'], 9_000]);
    assert.equal((await call('/api/item?key=nope', { token: API_TOKEN })).status, 404);
    assert.equal((await call('/api/item?key=ia')).status, 401);
  } finally {
    for (const k of keys) store.remove(k);
  }
});

test('a paused node that is still working says so, and offers Resume', async () => {
  const r = await call('/', { cookie: 'subfill_session=good' });
  assert.match(r.body, /pauses after this item/);
  assert.match(r.body, /value="resume-node"/);
  assert.match(r.body, /value="pause-node"/);
});

test('a JSON body that is not an object is refused with 400, not a 500', async () => {
  for (const body of ['null', '5', '"x"', '[1]']) {
    const r = await call('/api/ask', { method: 'POST', token: API_TOKEN, json: true, body });
    assert.equal(r.status, 400, body);
    assert.match(r.body, /JSON object/);
  }
});

test('Wake PC opens the lease window for half an hour', async () => {
  const before = woken.length;
  await call('/api/answer', { method: 'POST', token: API_TOKEN, json: true, body: JSON.stringify({ answer: 'wake' }) });
  assert.deepEqual(woken.slice(before), [30]);
});

test('subtitles of the same kind share one chip with a count, and ours is marked', async () => {
  const { subtitleChips } = await import('../src/views/layout.ts');
  const sub = (code2: string, path: string | null, hi = false) => ({ code2, path, forced: false, hi });
  const html = subtitleChips([sub('en', '/a.en.srt'), sub('en', '/b.en.srt'), sub('en', '/c.en.hi.srt', true), sub('ar', null)], true);
  assert.match(html, /title="\/a.en.srt\n\/b.en.srt">EN <small>&times;2<\/small>/);
  assert.match(html, />EN <small>HI<\/small><\/span>/);
  assert.match(html, /class="chip ar" title="a track inside the video">AR <small>in video<\/small>/);
  assert.match(html, /AR <small>machine<\/small>/);
  assert.equal(subtitleChips([], false), '<span class="dim">none</span>');
});

test('folder names are escaped, and odd filter names fall back to all instead of failing', async () => {
  const r = await call('/shows', { cookie: 'subfill_session=good' });
  assert.ok(r.body.includes('>a&#60;b</a>'));
  assert.ok(!r.body.includes('a<b'));
  for (const path of ['/shows?f=constructor', '/shows?f=__proto__', '/movies?f=toString', '/movies?f=constructor']) {
    const page = await call(path, { cookie: 'subfill_session=good' });
    assert.equal(page.status, 200, path);
  }
  const live = await call('/live?parts=constructor,__proto__,toString', { cookie: 'subfill_session=good' });
  assert.equal(live.status, 200);
  assert.deepEqual(JSON.parse(live.body), {});
});

test('Pause and Resume return to the page they were pressed on, live refresh included', async () => {
  const q = await call('/queue', { cookie: 'subfill_session=good' });
  assert.match(q.body, /name="op" value="pause-node"><input type="hidden" name="back" value="\/queue">/);
  const live = JSON.parse((await call('/live?parts=nodes&back=%2Fqueue', { cookie: 'subfill_session=good' })).body) as { nodes: string };
  assert.match(live.nodes, /name="back" value="\/queue"/);
  const evil = JSON.parse((await call('/live?parts=nodes&back=https%3A%2F%2Fevil.example', { cookie: 'subfill_session=good' })).body) as { nodes: string };
  assert.ok(!evil.nodes.includes('evil.example'));
  assert.match(evil.nodes, /name="back" value="\/"/);
});

test('every page has the sidebar: its menu marks the page, counts the failed, and lists the nodes live', async () => {
  const r = await call('/shows', { cookie: 'subfill_session=good' });
  assert.match(r.body, /<a href="\/shows" class="on" aria-current="page">/);
  assert.match(r.body, /href="\/items">.*All items<span class="n bad" title="failed">1<\/span>/);
  assert.match(r.body, /data-live="side"><div class="sn"><span class="dot working"><\/span><span class="sn-name">Mini \(CPU\)<\/span><span class="sn-state">30%</);
  assert.match(r.body, /href="\/logout"/);
  // A show's title in its page header is escaped like everywhere else.
  const show = await call('/show?id=7', { cookie: 'subfill_session=good' });
  assert.match(show.body, /<h1>Show &#60;b&#62;bold&#60;\/b&#62;/);
  const live = JSON.parse((await call('/live?parts=side', { cookie: 'subfill_session=good' })).body) as { side: string };
  assert.match(live.side, /PC \(GPU\)<\/span><span class="sn-state">offline/);
});

test('a show and a film can be marked not to translate from their pages', async () => {
  const show = await call('/show?id=7', { cookie: 'subfill_session=good' });
  assert.match(show.body, /name="key" value="series:7"><input type="hidden" name="op" value="exclude">/);
  assert.match(show.body, /Don&#39;t translate this show/);
  const r = await call('/action', { method: 'POST', cookie: 'subfill_session=good', body: 'key=series%3A7&op=exclude&back=%2Fshow%3Fid%3D7' });
  assert.equal(r.status, 303);
  assert.equal(r.headers.location, '/show?id=7');
  // The mark covers every episode of the show.
  assert.deepEqual(marks.at(-1), ['series:7', true, ['episode:1', 'episode:2']]);
  await call('/action', { method: 'POST', cookie: 'subfill_session=good', body: 'key=movie%3A5&op=include' });
  assert.deepEqual(marks.at(-1), ['movie:5', false, ['movie:5']]);
  const films = await call('/movies', { cookie: 'subfill_session=good' });
  assert.match(films.body, /name="key" value="movie:5"><input type="hidden" name="op" value="exclude">/);
  assert.match(films.body, /Not translated<span class="c">0</);
});

test('the shows header counts what the All filter lists, without the marked shows', async () => {
  store.setExcluded('series:8', true, []);
  try {
    const r = await call('/shows', { cookie: 'subfill_session=good' });
    assert.match(r.body, /<p class="sub">1 shows\./);
    assert.match(r.body, />All<span class="c">1</);
    assert.match(r.body, /Not translated<span class="c">1</);
  } finally {
    store.setExcluded('series:8', false, []);
  }
});

test('the queue offers arrows to move each ready item, and a show page offers Translate this show now', async () => {
  store.insert({ key: 'episode:2', kind: 'episode', bazarr_id: 2, title: 'Second', video_path: '/data/v2.mkv', source_path: null, source_lang: null, out_path: null, state: 'eligible', note: null, eligible_at: 0 });
  store.insert({ key: 'episode:3', kind: 'episode', bazarr_id: 3, title: 'Third', video_path: '/data/v3.mkv', source_path: null, source_lang: null, out_path: null, state: 'eligible', note: null, eligible_at: 0 });
  try {
    const q = await call('/queue', { cookie: 'subfill_session=good' });
    assert.match(q.body, /name="op" value="down"><input type="hidden" name="back" value="\/queue"><button class="btn mv" title="One down"/);
    assert.match(q.body, /<span class="btn ghost" aria-hidden="true">/);
    const show = await call('/show?id=7', { cookie: 'subfill_session=good' });
    assert.match(show.body, /value="series:7"><input type="hidden" name="op" value="show-now">/);
    const r = await call('/action', { method: 'POST', cookie: 'subfill_session=good', body: 'key=series%3A7&op=show-now&back=%2Fshow%3Fid%3D7' });
    assert.equal(r.status, 303);
    assert.deepEqual(marks.at(-1), ['series:7', true, ['episode:1', 'episode:2']]);
    assert.equal((await call('/action', { method: 'POST', cookie: 'subfill_session=good', body: 'key=series%3A9&op=show-now' })).status, 409);
  } finally {
    store.remove('episode:2');
    store.remove('episode:3');
  }
});

test('the Turn on button wakes the PC through the page, and a refusal shows why', async () => {
  // This page's deps have no turnOnPc: the press says it is not set up.
  const r = await call('/action', { method: 'POST', cookie: 'subfill_session=good', body: 'key=pc&op=pc-turn-on&back=%2F' });
  assert.equal(r.status, 409);
  assert.match(r.body, /not set up/);
});

// Items for the control API's tests, each with its own video, in a state.
function put(key: string, state: Item['state'], extra: Partial<Item> = {}): void {
  store.insert({ key, kind: 'episode', bazarr_id: 0, title: `T ${key}`, video_path: `/data/${key}.mkv`, source_path: null, source_lang: null, out_path: null, state, note: null, eligible_at: 0 });
  const fields = Object.keys(extra);
  if (fields.length) {
    store.db.prepare(`UPDATE items SET ${fields.map((f) => `${f} = ?`).join(', ')} WHERE key = ?`).run(...fields.map((f) => (extra as Record<string, string | number | null>)[f]), key);
  }
}

type Entry = { key: string; title: string; state: string; note: string | null; seriesId: number | null; at: number; ops: string[] };
type QueueBody = Record<'ready' | 'retrying' | 'waiting' | 'failed' | 'skipped' | 'done', Entry[]> & Record<'readyTotal' | 'retryingTotal' | 'waitingTotal' | 'failedTotal' | 'skippedTotal', number>;

test('the control API wants its token, and is off without one', async () => {
  for (const [path, method] of [['/api/queue', 'GET'], ['/api/shows', 'GET'], ['/api/item', 'POST'], ['/api/show', 'POST'], ['/api/node', 'POST']]) {
    assert.equal((await call(path, { method })).status, 401, path);
    assert.equal((await call(path, { method, token: 'wrong' })).status, 401, path);
    assert.equal((await call(path, { method, cookie: 'subfill_session=good' })).status, 401, path);
  }
  const off = startWeb({ store, library, worker: {} as never, status: () => status, setNodePaused: () => null, loginUrl: 'http://subfill-login:8000', fetcher: gate }, 0);
  try {
    await new Promise((r) => off.once('listening', r));
    const port = (off.address() as AddressInfo).port;
    const r = await new Promise<number>((resolve, reject) => {
      const req = request(`http://127.0.0.1:${port}/api/queue`, { headers: { authorization: `Bearer ${API_TOKEN}` } });
      req.on('response', (res) => (res.resume(), resolve(res.statusCode ?? 0)));
      req.on('error', reject);
      req.end();
    });
    assert.equal(r, 404);
  } finally {
    off.close();
  }
  // The reads are GET only; the acts are POST only. GET /api/item reads one item.
  assert.equal((await call('/api/show', { token: API_TOKEN })).status, 405);
  assert.equal((await call('/api/item', { token: API_TOKEN })).status, 404);
  assert.equal((await call('/api/queue', { method: 'POST', token: API_TOKEN, json: true, body: '{}' })).status, 404);
});

test('the queue lists each part in its order, with totals and the ops each item offers', async () => {
  const later = Date.now() + 3_600_000;
  store.setExcluded('series:50', true, []);
  const keys = ['r1', 'r2', 'r3', 'retry1', 'wait1', 'wait2', 'fail1', 'failm', 'skip1', 'skip2', 'skipm', 'done1', 'done2', 'donem', 'waitm'];
  try {
    put('r1', 'eligible', { priority: 3, series_id: 7 });
    put('r2', 'eligible', { priority: 2 });
    put('r3', 'eligible', { priority: 1 });
    put('retry1', 'eligible', { eligible_at: later, note: 'failed, will try again' });
    put('wait1', 'waiting', { eligible_at: later + 2 });
    put('wait2', 'waiting', { eligible_at: later + 1 });
    put('fail1', 'failed', { note: 'boom', updated_at: 5_000 });
    put('failm', 'failed', { series_id: 50, updated_at: 4_000 });
    put('skip1', 'skipped', { note: 'skipped by you', updated_at: 1_000 });
    put('skip2', 'skipped', { note: 'skipped by you', updated_at: 2_000 });
    put('skipm', 'skipped', { note: EXCLUDED_NOTE, updated_at: 3_000 });
    put('done1', 'done', { finished_at: 10_000 });
    put('done2', 'done', { finished_at: 20_000 });
    put('donem', 'done', { finished_at: 15_000, series_id: 50 });
    put('waitm', 'waiting', { eligible_at: later + 3, series_id: 50 });

    const r = await call('/api/queue', { token: API_TOKEN });
    assert.equal(r.status, 200);
    assert.match(String(r.headers['content-type']), /application\/json/);
    const q = JSON.parse(r.body) as QueueBody;
    // Ready, in the order the nodes take them: the first cannot go up, the last cannot go down.
    assert.deepEqual(q.ready.map((e) => [e.key, e.ops]), [
      ['r1', ['now', 'skip', 'down', 'bottom']],
      ['r2', ['now', 'skip', 'top', 'up', 'down', 'bottom']],
      ['r3', ['now', 'skip', 'top', 'up']],
    ]);
    assert.deepEqual(q.ready[0], { key: 'r1', title: 'T r1', state: 'eligible', note: null, seriesId: 7, at: 0, ops: ['now', 'skip', 'down', 'bottom'] });
    assert.equal(q.readyTotal, 3);
    assert.deepEqual(q.retrying.map((e) => [e.key, e.at, e.ops]), [['retry1', later, ['now', 'skip']]]);
    assert.equal(q.retryingTotal, 1);
    // Waiting, soonest first; a marked one offers only Skip.
    assert.deepEqual(q.waiting.map((e) => [e.key, e.ops]), [
      ['wait2', ['now', 'skip']],
      ['wait1', ['now', 'skip']],
      ['waitm', ['skip']],
    ]);
    assert.equal(q.waitingTotal, 3);
    // Failed, newest first (episode:1 from the start of this file is the newest).
    assert.deepEqual(q.failed.map((e) => [e.key, e.ops]).slice(-2), [
      ['fail1', ['retry', 'skip']],
      ['failm', ['skip']],
    ]);
    assert.equal(q.failed.find((e) => e.key === 'fail1')?.at, 5_000);
    assert.equal(q.failedTotal, 3);
    // Skipped by the owner only, newest first: the one a mark set aside is not here.
    assert.deepEqual(q.skipped.map((e) => [e.key, e.at, e.ops]), [
      ['skip2', 2_000, ['unskip']],
      ['skip1', 1_000, ['unskip']],
    ]);
    assert.equal(q.skippedTotal, 2);
    // Done, most recently finished first, each offering Translate again unless marked.
    assert.deepEqual(q.done.map((e) => [e.key, e.at, e.ops]), [
      ['done2', 20_000, ['again']],
      ['donem', 15_000, []],
      ['done1', 10_000, ['again']],
    ]);
    // The real count of finished items, not the few listed.
    assert.equal((q as unknown as { doneTotal: number }).doneTotal, store.counts().done);

    // A limit cuts every list; the last ready shown is not the last ready, so it can still go down.
    const two = JSON.parse((await call('/api/queue?limit=2', { token: API_TOKEN })).body) as QueueBody;
    assert.deepEqual(two.ready.map((e) => [e.key, e.ops]), [
      ['r1', ['now', 'skip', 'down', 'bottom']],
      ['r2', ['now', 'skip', 'top', 'up', 'down', 'bottom']],
    ]);
    assert.equal(two.readyTotal, 3);
    for (const part of ['waiting', 'failed', 'done'] as const) assert.equal(two[part].length, 2, part);
    const one = JSON.parse((await call('/api/queue?limit=1', { token: API_TOKEN })).body) as QueueBody;
    assert.deepEqual(one.ready[0].ops, ['now', 'skip', 'down', 'bottom']);
    for (const bad of ['0', '51', 'abc', '2.5', '-1']) {
      const b = await call(`/api/queue?limit=${bad}`, { token: API_TOKEN });
      assert.equal(b.status, 400, bad);
      assert.match(JSON.parse(b.body).error, /limit/);
    }
  } finally {
    for (const k of keys) store.remove(k);
    store.setExcluded('series:50', false, []);
  }
});

test('a lone ready item offers no moves, and an empty queue is empty lists', async () => {
  put('alone', 'eligible');
  try {
    const q = JSON.parse((await call('/api/queue', { token: API_TOKEN })).body) as QueueBody;
    assert.deepEqual(q.ready.map((e) => [e.key, e.ops]), [['alone', ['now', 'skip']]]);
  } finally {
    store.remove('alone');
  }
  const q = JSON.parse((await call('/api/queue', { token: API_TOKEN })).body) as QueueBody;
  assert.deepEqual([q.ready, q.retrying, q.skipped, q.done], [[], [], [], []]);
  assert.deepEqual([q.readyTotal, q.retryingTotal, q.skippedTotal], [0, 0, 0]);
});

test('the item ops follow the page rules, and a mark takes away the ones that bring an item back', () => {
  const item = (state: Item['state'], note: string | null = null) => ({ key: 'k', state, note }) as Item;
  assert.deepEqual(itemOps(item('waiting'), { marked: false }), ['now', 'skip']);
  assert.deepEqual(itemOps(item('eligible'), { marked: false, place: { first: true, last: true } }), ['now', 'skip']);
  assert.deepEqual(itemOps(item('failed'), { marked: false }), ['retry', 'skip']);
  assert.deepEqual(itemOps(item('no_source'), { marked: false }), ['skip']);
  assert.deepEqual(itemOps(item('skipped', 'skipped by you'), { marked: false }), ['unskip']);
  assert.deepEqual(itemOps(item('skipped', EXCLUDED_NOTE), { marked: false }), []);
  assert.deepEqual(itemOps(item('done'), { marked: false }), ['again']);
  for (const s of ['translating', 'replaced', 'gone'] as const) assert.deepEqual(itemOps(item(s), { marked: false }), [], s);
  // Marked: Skip, Down and Bottom stay, the rest go.
  assert.deepEqual(itemOps(item('eligible'), { marked: true, place: { first: false, last: false } }), ['skip', 'down', 'bottom']);
  assert.deepEqual(itemOps(item('done'), { marked: true }), []);
  assert.deepEqual(itemOps(item('skipped'), { marked: true }), []);
  assert.deepEqual(itemOps(item('failed'), { marked: true }), ['skip']);
  assert.deepEqual(moveOps(false, false), ['top', 'up', 'down', 'bottom']);
});

test('the shows list names each show by title with its queued and missing counts', async () => {
  const r = await call('/api/shows', { token: API_TOKEN });
  assert.equal(r.status, 200);
  const { shows } = JSON.parse(r.body) as { shows: Record<string, unknown>[] };
  assert.deepEqual(shows, [
    { key: 'series:8', title: 'Empty', year: null, episodes: 0, queued: 0, missing: 0, excluded: false, canGoFirst: false },
    // Its one gap is a failed episode, which "translate this show now" moves.
    { key: 'series:7', title: 'Show <b>bold</b>', year: '2020', episodes: 2, queued: 0, missing: 1, excluded: false, canGoFirst: true },
  ]);
  // Its failed episode back in the queue: queued, no longer missing.
  store.db.prepare(`UPDATE items SET state = 'eligible' WHERE key = 'episode:1'`).run();
  // With no source subtitle instead, it lacks Arabic but nothing can put it first.
  store.db.prepare(`UPDATE items SET state = 'no_source' WHERE key = 'episode:1'`).run();
  try {
    const s7 = (JSON.parse((await call('/api/shows', { token: API_TOKEN })).body) as { shows: Record<string, unknown>[] }).shows[1];
    assert.deepEqual([s7.missing, s7.canGoFirst], [1, false]);
  } finally {
    store.db.prepare(`UPDATE items SET state = 'eligible' WHERE key = 'episode:1'`).run();
  }
  try {
    const s7 = (JSON.parse((await call('/api/shows', { token: API_TOKEN })).body) as { shows: Record<string, unknown>[] }).shows[1];
    assert.deepEqual([s7.queued, s7.missing], [1, 0]);
  } finally {
    store.db.prepare(`UPDATE items SET state = 'failed' WHERE key = 'episode:1'`).run();
  }
  store.setExcluded('series:7', true, []);
  try {
    const s7 = (JSON.parse((await call('/api/shows', { token: API_TOKEN })).body) as { shows: Record<string, unknown>[] }).shows[1];
    assert.deepEqual([s7.excluded, s7.missing, s7.canGoFirst], [true, 0, false]);
  } finally {
    store.setExcluded('series:7', false, []);
  }
});
test('a show whose only queued episode is being translated cannot go first, on the API or the page', async () => {
  store.db.prepare(`UPDATE items SET state = 'translating' WHERE key = 'episode:1'`).run();
  try {
    const s7 = (JSON.parse((await call('/api/shows', { token: API_TOKEN })).body) as { shows: Record<string, unknown>[] }).shows[1];
    assert.deepEqual([s7.queued, s7.canGoFirst], [1, false]);
    const page = await call('/show?id=7', { cookie: 'subfill_session=good' });
    assert.doesNotMatch(page.body, /value="show-now"/);
  } finally {
    store.db.prepare(`UPDATE items SET state = 'failed' WHERE key = 'episode:1'`).run();
  }
});


test('an item op goes to the worker, and its refusal comes back as a 409', async () => {
  const post = (path: string, body: unknown) => call(path, { method: 'POST', token: API_TOKEN, json: true, body: typeof body === 'string' ? body : JSON.stringify(body) });
  for (const op of ['now', 'top', 'up', 'down', 'bottom', 'retry', 'skip', 'unskip', 'again']) {
    const r = await post('/api/item', { key: 'episode:1', op });
    assert.equal(r.status, 200, op);
    assert.deepEqual(JSON.parse(r.body), { ok: true });
    assert.deepEqual(acted.at(-1), ['episode:1', op]);
  }
  const refused = await post('/api/item', { key: 'bad', op: 'retry' });
  assert.equal(refused.status, 409);
  assert.deepEqual(JSON.parse(refused.body), { error: 'cannot do that' });
  const before = acted.length;
  for (const body of [{ key: 'episode:1', op: 'explode' }, { key: 'episode:1' }, { op: 'skip' }, { key: '', op: 'skip' }, { key: 5, op: 'skip' }, { key: 'episode:1', op: 'pause-node' }, 'not json', '[1]']) {
    const r = await post('/api/item', body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(typeof JSON.parse(r.body).error, 'string');
  }
  assert.equal(acted.length, before);
});

test('a show op marks it, lifts the mark, or puts it first, and a refusal comes back as a 409', async () => {
  const post = (body: unknown) => call('/api/show', { method: 'POST', token: API_TOKEN, json: true, body: JSON.stringify(body) });
  assert.equal((await post({ key: 'series:7', op: 'exclude' })).status, 200);
  assert.deepEqual(marks.at(-1), ['series:7', true, ['episode:1', 'episode:2']]);
  assert.equal((await post({ key: 'series:7', op: 'include' })).status, 200);
  assert.deepEqual(marks.at(-1), ['series:7', false, ['episode:1', 'episode:2']]);
  const before = marks.length;
  assert.equal((await post({ key: 'series:7', op: 'now' })).status, 200);
  assert.deepEqual(marks.at(-1), ['series:7', true, ['episode:1', 'episode:2']]);
  assert.equal(marks.length, before + 1);
  const refused = await post({ key: 'series:9', op: 'now' });
  assert.equal(refused.status, 409);
  assert.deepEqual(JSON.parse(refused.body), { error: 'nothing in this show is waiting to be translated' });
  const count = marks.length;
  for (const body of [{ key: 'movie:5', op: 'exclude' }, { key: 'series:x', op: 'now' }, { key: 'series:7', op: 'skip' }, { key: 'series:7' }, {}]) {
    assert.equal((await post(body)).status, 400, JSON.stringify(body));
  }
  assert.equal(marks.length, count);
});

test('a node is paused and resumed through the API, and an unknown one is a 409', async () => {
  const post = (body: unknown) => call('/api/node', { method: 'POST', token: API_TOKEN, json: true, body: JSON.stringify(body) });
  assert.equal((await post({ name: 'pc', paused: true })).status, 200);
  assert.equal((await post({ name: 'pc', paused: false })).status, 200);
  assert.deepEqual(paused.slice(-2), [['pc', true], ['pc', false]]);
  const unknown = await post({ name: 'nope', paused: true });
  assert.equal(unknown.status, 409);
  assert.deepEqual(JSON.parse(unknown.body), { error: 'no node called nope' });
  const count = paused.length;
  for (const body of [{ name: 'pc', paused: 'yes' }, { name: 'pc' }, { paused: true }, { name: '', paused: true }]) {
    assert.equal((await post(body)).status, 400, JSON.stringify(body));
  }
  assert.equal(paused.length, count);
});

const cookie = 'subfill_session=good';
const finding = (path: string, state: Check['state'], kind: Check['found']['kind'], over: Partial<Check> = {}) => ({
  path,
  key: 'movie:5',
  title: 'A Film <b>',
  video_path: '/data/f.mkv',
  english_path: '/data/f.en.srt',
  sig: 'x',
  state,
  found: { kind, plan: { scale: 1, pieces: [{ from: 0, offset: -5 }] }, coverage: 1, off: { typical: -5, worst: 130 }, missing: 1310 },
  note: null,
  ...over,
});

test('the timing page says it is still checking before the first check is done', async () => {
  assert.match((await call('/timing', { cookie })).body, /first check of the library is still running/);
});

test('the timing page lists what is off in words, with Fix, and the other lists apart', async () => {
  const timing = new TimingStore(store.db);
  timing.setTotals({ arabic: 10, unchecked: 4 });
  timing.record(finding('/data/a.ar.srt', 'bad', 'shift'));
  timing.record(finding('/data/b.ar.srt', 'bad', 'cut', { note: 'Not fixed: <i>none</i> fits' }));
  timing.record(finding('/data/c.ar.srt', 'unsure', 'speed'));
  timing.record(finding('/data/d.ar.srt', 'english_off', 'steps'));
  timing.record(finding('/data/e.ar.srt', 'ok', 'ok'));
  timing.record(finding('/data/s.ar.srt', 'suspect', 'shift'));
  timing.retryLater(timing.byPath('/data/s.ar.srt')!.id, 9e15);
  const off = (await call('/timing', { cookie })).body;
  assert.match(off, /the sound of 1 of them could not be read and is tried again later/);
  assert.match(off, /1 keep time but leave more than 5 minutes of scenes without Arabic/);
  assert.match(off, /A Film &#60;b&#62;/);
  assert.match(off, /5\.0 s too late all the way through/);
  assert.match(off, /Made for another cut: about 22 min of scenes have no Arabic/);
  assert.match(off, /Not fixed: &#60;i&#62;none/);
  assert.match(off, /Fix: find another/);
  assert.match(off, /4 of 10 could not be checked/);
  assert.doesNotMatch(off, /c\.ar\.srt|d\.ar\.srt/);
  const unsure = (await call('/timing?f=unsure', { cookie })).body;
  assert.match(unsure, /c\.ar\.srt[\s\S]*another playback speed: up to 2 min off[\s\S]*fix-timing/);
  const wrongEnglish = (await call('/timing?f=english', { cookie })).body;
  assert.match(wrongEnglish, /d\.ar\.srt/);
  assert.doesNotMatch(wrongEnglish, /fix-timing/);
  assert.match((await call('/timing?q=nomatch', { cookie })).body, /No subtitle matches/);
  // The live refresh keeps the filter of the page that asks.
  const live = JSON.parse((await call(`/live?parts=timing&back=${encodeURIComponent('/timing?f=unsure')}`, { cookie })).body);
  assert.match(live.timing, /c\.ar\.srt/);
  assert.doesNotMatch(live.timing, /a\.ar\.srt/);
});

test('Fix and Undo reach the checker, a refusal is shown, and strangers reach neither', async () => {
  const post = (body: string, c?: string) => call('/action', { method: 'POST', body, cookie: c });
  assert.equal((await post('key=1&op=fix-timing')).headers.location, '/login?next=%2F');
  assert.deepEqual(timed, []);
  assert.equal((await post('key=1&op=fix-timing&back=%2Ftiming', cookie)).headers.location, '/timing');
  assert.equal((await post('key=3&op=undo-timing&back=%2Ftiming', cookie)).status, 303);
  const refused = await post('key=99&op=fix-timing', cookie);
  assert.equal(refused.status, 409);
  assert.match(refused.body, /already being fixed/);
  assert.equal((await post('key=1%20OR%201&op=fix-timing', cookie)).status, 409);
  assert.deepEqual(timed, [['fix', 1], ['undo', 3], ['fix', 99]]);
});

test('a fix shows on the Fixed list with Undo, and by name in the activity', async () => {
  const timing = new TimingStore(store.db);
  const fix = timing.startFix(timing.byPath('/data/a.ar.srt')!);
  timing.endFix(fix.id, 'working', 'fixed', 'moved its lines to fit the video', 'h');
  store.log('movie:5', 'fixed the Arabic timing');
  assert.match((await call('/timing?f=fixed', { cookie })).body, /subfill moved its lines to fit the video[\s\S]*undo-timing/);
  assert.match((await call('/activity', { cookie })).body, /A Film \(1999\)[\s\S]*fixed the Arabic timing/);
});

test('Fix all asks on a page of its own, which changes nothing by being opened', async () => {
  const timing = new TimingStore(store.db);
  timing.record(finding('/data/all1.ar.srt', 'bad', 'speed', { title: 'Bulk & one' }));
  timing.record(finding('/data/all2.ar.srt', 'bad', 'steps', { title: 'Bulk & two' }));
  timing.record(finding('/data/all3.ar.srt', 'bad', 'mismatch', { title: 'Bulk & three' }));
  const list = (await call('/timing?q=Bulk', { cookie })).body;
  assert.match(list, /href="\/timing\/fix-all\?q=Bulk">Fix all 2 found</);
  assert.doesNotMatch(list, /stop-timing/);
  assert.doesNotMatch((await call('/timing?f=unsure', { cookie })).body, /fix-all/);
  const ask = (await call('/timing/fix-all?q=Bulk+%26', { cookie })).body;
  assert.match(ask, /Fix 2 subtitles\?/);
  assert.match(ask, /matching &quot;Bulk &#38;&quot;/);
  assert.match(ask, /<b>1<\/b> made for another playback speed/);
  assert.match(ask, /Left out: 1 that needs another subtitle/);
  assert.match(ask, /name="key" value="2:Bulk &#38;"/);
  assert.deepEqual(bulk, []);
  assert.match((await call('/timing/fix-all?q=nomatch', { cookie })).body, /Nothing to fix/);
  assert.equal((await call('/timing/fix-all')).status, 302);
});

test('Fix all and Stop reach the checker as confirmed, and nothing else does', async () => {
  const post = (fields: Record<string, string>, c: string | undefined = cookie) => call('/action', { method: 'POST', body: new URLSearchParams(fields).toString(), cookie: c });
  assert.equal((await call('/action', { method: 'POST', body: 'key=2%3A&op=fix-all-timing' })).status, 302);
  for (const key of ['', 'all', '-1:', '1e3:', `2:${'x'.repeat(101)}`]) assert.equal((await post({ key, op: 'fix-all-timing' })).status, 409, key);
  assert.deepEqual(bulk, []);
  assert.equal((await post({ key: '2:a:b & c', op: 'fix-all-timing', back: '/timing' })).headers.location, '/timing');
  assert.match((await post({ key: '9:', op: 'fix-all-timing' })).body, /the list changed/);
  assert.equal((await post({ key: 'all', op: 'stop-timing', back: '/timing' })).status, 303);
  assert.deepEqual(bulk, [[2, 'a:b & c'], [9, ''], 'stop']);
  const timing = new TimingStore(store.db);
  timing.queueAll('Bulk');
  assert.match((await call('/timing', { cookie })).body, /Stop the 2 waiting/);
  timing.unqueueAll();
});

test('every fix can be found again to undo, however many there are', async () => {
  const timing = new TimingStore(store.db);
  for (let i = 0; i < 302; i++) {
    const path = `/data/many${i}.ar.srt`;
    timing.record(finding(path, 'bad', 'shift', { title: `Many number ${i}.` }));
    timing.endFix(timing.startFix(timing.byPath(path)!).id, 'working', 'fixed', 'moved its lines', 'h');
    timing.forget(path);
  }
  const all = (await call('/timing?f=fixed', { cookie })).body;
  assert.match(all, /Showing 300 of 30\d\. Search to find the rest/);
  assert.doesNotMatch(all, /Many number 0\./);
  const one = (await call('/timing?f=fixed&q=number+0.', { cookie })).body;
  assert.match(one, /Many number 0\.[\s\S]*undo-timing/);
  assert.match(one, /type="search" name="q" value="number 0."/);
});
